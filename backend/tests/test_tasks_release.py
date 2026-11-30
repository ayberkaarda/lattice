"""The release targets of tasks.py: backup, restore and the production smoke run.

These tests cover the pure parts (command construction, environment handling,
refusals, parsing). The targets themselves run for real in ``tasks.py
prod-smoke`` (CI job ``prod-smoke``), which round-trips a backup.
"""

from __future__ import annotations

import datetime as dt
import importlib.util
import sys
from typing import TYPE_CHECKING, Any

import pytest

from tests.security.paths import REPO

if TYPE_CHECKING:
    import argparse
    from pathlib import Path
    from types import ModuleType


def _load_tasks() -> ModuleType:
    spec = importlib.util.spec_from_file_location("lattice_tasks", REPO / "tasks.py")
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    # dataclasses look the defining module up in sys.modules.
    sys.modules["lattice_tasks"] = module
    spec.loader.exec_module(module)
    return module


tasks: Any = _load_tasks()


def _args(*argv: str) -> argparse.Namespace:
    parsed: argparse.Namespace = tasks.build_parser().parse_args(argv)
    return parsed


def test_production_compose_commands_ignore_lattice_and_compose_variables() -> None:
    env = {
        "PATH": "/bin",
        "LATTICE_SECRET_KEY": "from-a-dev-env-file",
        "COMPOSE_PROJECT_NAME": "elsewhere",
        "COMPOSE_FILE": "compose.yaml",
    }

    assert tasks.compose_env(env) == {"PATH": "/bin"}


def test_the_prod_stack_reads_only_its_env_file(tmp_path: Path) -> None:
    env_file = tmp_path / "prod.env"
    stack = tasks.prod_stack(env_file, {"LATTICE_DEBUG": "true", "PATH": "/bin"}, "p")

    assert stack.compose == (
        "docker",
        "compose",
        "-f",
        "compose.prod.yaml",
        "--env-file",
        str(env_file),
        "--project-name",
        "p",
    )
    assert dict(stack.env) == {"PATH": "/bin"}


def test_the_dev_stack_is_the_development_compose_file() -> None:
    stack = tasks.select_stack(_args("backup", "--stack", "dev"), {"PATH": "/bin"})

    assert stack.compose == tasks.COMPOSE
    assert stack.label == "dev"


def test_a_missing_production_env_file_is_reported(tmp_path: Path) -> None:
    args = _args("backup", "--env-file", str(tmp_path / "absent.env"))

    with pytest.raises(tasks.TaskError, match=r"copy deploy/prod\.env\.example"):
        tasks.select_stack(args, {})


def test_database_commands_run_inside_the_db_container_without_credentials(
    tmp_path: Path,
) -> None:
    stack = tasks.prod_stack(tmp_path / "prod.env", {})

    command = stack.exec_db(tasks.PG_DUMP)

    assert command[-6:-1] == ("exec", "-T", "db", "sh", "-c")
    assert "--format=custom" in tasks.PG_DUMP
    # The container's own variables, expanded by its shell, not by the host.
    assert '"$POSTGRES_USER"' in tasks.PG_DUMP
    assert "PASSWORD" not in " ".join(command)


def test_restore_swaps_the_databases_in_one_transaction_and_keeps_the_previous_one() -> None:
    script = tasks.PG_RESTORE

    assert script.startswith("set -u\n")
    assert script.index('createdb -- "$staging"') < script.index("pg_restore")
    assert "--single-transaction --exit-on-error" in script
    # Disabling connections and both renames commit together or not at all.
    swap = script[script.index("BEGIN;") : script.index("COMMIT;")]
    assert 'ALTER DATABASE :"db" WITH ALLOW_CONNECTIONS false;' in swap
    assert 'ALTER DATABASE :"db" RENAME TO :"previous";' in swap
    assert 'ALTER DATABASE :"staging" RENAME TO :"db";' in swap
    assert script.index("pg_restore") < script.index("BEGIN;")
    # No earlier recovery copy is dropped; each restore keeps its own.
    dropped = [line for line in script.splitlines() if "dropdb" in line]
    assert dropped
    assert all("previous" not in line for line in dropped)
    assert 'previous="${db}_pre_${stamp}"' in script


def test_each_restore_has_its_own_staging_database_and_drops_only_that_one() -> None:
    script = tasks.PG_RESTORE

    assert 'staging="${db}_restore_${stamp}"' in script
    # createdb refuses an existing name; nothing is dropped beforehand.
    assert "--if-exists" not in script
    assert 'createdb -- "$staging" || unchanged' in script
    # The only drop is of this invocation's staging copy (behaviour is tested
    # with stub tools in test_tasks_restore_script.py).
    dropped = [line.strip() for line in script.splitlines() if "dropdb" in line]
    assert dropped == [
        'dropdb --force -- "$staging" || echo "restore: drop the staging copy $staging by hand" >&2'
    ]


def test_database_names_are_quoted_by_psql_never_pasted_into_sql() -> None:
    script = tasks.PG_RESTORE

    assert "'$db'" not in script
    assert '\\"$db\\"' not in script
    assert ":'db'" in script
    assert 'dropdb --force -- "$staging"' in script


@pytest.mark.parametrize("script", ["PG_RESTORE", "PG_PREFLIGHT"])
def test_scripts_validate_the_database_name_first(script: str) -> None:
    text = getattr(tasks, script)

    assert text.index(tasks.NAME_CHECK) < text.index("pg_restore")


class _Docker:
    """Records commands.

    ``fail_on``: run() raises for the command containing it. ``codes``: exit
    status that run_status() returns per command fragment (default 0).
    ``running``: output of each ``compose ps`` in turn (the last one repeats).
    """

    def __init__(self, running: str = "backend\nworker\nbeat\nredis\nedge\ndb\n") -> None:
        self.commands: list[str] = []
        self.running = [running]
        self.fail_on = ""
        self.codes: dict[str, int] = {}

    def run(self, command: tuple[str, ...], *_: object, **__: object) -> None:
        text = " ".join(command)
        self.commands.append(text)
        if self.fail_on and self.fail_on in text:
            message = f"exit code 1: {text[:40]}"
            raise tasks.TaskError(message)

    def run_status(self, command: tuple[str, ...], *_: object, **__: object) -> int:
        text = " ".join(command)
        self.commands.append(text)
        return next((code for part, code in self.codes.items() if part in text), 0)

    def capture(self, command: tuple[str, ...], *_: object, **__: object) -> str:
        self.commands.append(" ".join(command))
        return self.running.pop(0) if len(self.running) > 1 else self.running[0]

    def index(self, fragment: str) -> int:
        return next(i for i, text in enumerate(self.commands) if fragment in text)

    def has(self, fragment: str) -> bool:
        return any(fragment in text for text in self.commands)


@pytest.fixture
def docker(monkeypatch: pytest.MonkeyPatch) -> _Docker:
    fake = _Docker()
    monkeypatch.setattr(tasks, "run", fake.run)
    monkeypatch.setattr(tasks, "run_status", fake.run_status)
    monkeypatch.setattr(tasks, "capture", fake.capture)
    return fake


@pytest.fixture
def dump(tmp_path: Path) -> Path:
    path = tmp_path / "lattice.dump"
    path.write_bytes(b"PGDMP archive")
    return path


def _stack(tmp_path: Path) -> object:
    return tasks.prod_stack(tmp_path / "prod.env", {})


def test_restore_checks_name_and_dump_before_stopping_anything(
    docker: _Docker, dump: Path, tmp_path: Path
) -> None:
    tasks.restore_database(_stack(tmp_path), dump)

    assert docker.index(tasks.PG_PREFLIGHT) < docker.index(" stop backend worker beat")
    assert docker.index(" stop backend worker beat") < docker.index(tasks.PG_RESTORE)


def test_a_failed_restore_keeps_the_live_database_and_leaves_services_stopped(
    docker: _Docker, dump: Path, tmp_path: Path
) -> None:
    docker.codes[tasks.PG_RESTORE] = tasks.RESTORE_UNCHANGED

    with pytest.raises(tasks.TaskError) as caught:
        tasks.restore_database(_stack(tmp_path), dump, start=True)

    message = str(caught.value)
    assert "live database is unchanged" in message
    assert "up --detach --wait backend worker beat" in message
    assert not docker.has("FLUSHALL")
    assert not docker.has(" up ")


def test_a_failed_preflight_stops_nothing(docker: _Docker, dump: Path, tmp_path: Path) -> None:
    docker.fail_on = tasks.PG_PREFLIGHT

    with pytest.raises(tasks.TaskError):
        tasks.restore_database(_stack(tmp_path), dump)

    assert not docker.has(" stop ")


def test_a_failed_redis_flush_is_reported_and_starts_nothing(
    docker: _Docker, dump: Path, tmp_path: Path
) -> None:
    docker.fail_on = "FLUSHALL"

    with pytest.raises(tasks.TaskError, match="database was restored, but Redis"):
        tasks.restore_database(_stack(tmp_path), dump, start=True)

    assert not docker.has(" up ")


def test_restore_starts_nothing_by_default_and_names_the_next_command(
    docker: _Docker, dump: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    tasks.restore_database(_stack(tmp_path), dump)

    assert docker.has("FLUSHALL")
    assert not docker.has(" up ")
    assert "up --detach --wait" in capsys.readouterr().out


def test_restore_with_start_restarts_only_what_was_running(
    docker: _Docker, dump: Path, tmp_path: Path
) -> None:
    docker.running = ["worker\nredis\ndb\n"]

    tasks.restore_database(_stack(tmp_path), dump, start=True)

    assert docker.has(" stop worker")
    assert docker.commands[-1].endswith("up --detach --wait worker")


def test_an_unknown_swap_outcome_flushes_nothing_and_says_do_not_start(
    docker: _Docker, dump: Path, tmp_path: Path
) -> None:
    # Any other status, e.g. the docker exec stream broke during the swap.
    docker.codes[tasks.PG_RESTORE] = tasks.RESTORE_UNKNOWN

    with pytest.raises(tasks.TaskError) as caught:
        tasks.restore_database(_stack(tmp_path), dump, start=True)

    message = str(caught.value)
    assert "UNKNOWN whether the restored database is live" in message
    assert "do not start" in message
    assert "pg_database" in message
    assert not docker.has("FLUSHALL")
    assert not docker.has(" up ")


def test_a_broken_exec_stream_is_treated_as_unknown(
    docker: _Docker, dump: Path, tmp_path: Path
) -> None:
    docker.codes[tasks.PG_RESTORE] = 255

    with pytest.raises(tasks.TaskError, match="UNKNOWN"):
        tasks.restore_database(_stack(tmp_path), dump)

    assert not docker.has("FLUSHALL")


def test_a_partial_start_reports_exactly_which_services_run(
    docker: _Docker, dump: Path, tmp_path: Path
) -> None:
    docker.running = ["backend\nworker\nbeat\nredis\ndb\n", "backend\nredis\ndb\n"]
    docker.fail_on = "up --detach --wait backend worker beat"

    with pytest.raises(tasks.TaskError) as caught:
        tasks.restore_database(_stack(tmp_path), dump, start=True)

    message = str(caught.value)
    assert "the database was restored" in message
    assert "running: backend" in message
    assert "not running: worker, beat" in message


def test_the_restore_target_passes_start_through(
    monkeypatch: pytest.MonkeyPatch, dump: Path
) -> None:
    calls: list[bool] = []
    monkeypatch.setattr(tasks, "select_stack", lambda *_: None)
    monkeypatch.setattr(tasks, "restore_database", lambda _s, _d, *, start: calls.append(start))

    tasks.restore(_args("restore", str(dump), "--yes"), {})
    tasks.restore(_args("restore", str(dump), "--yes", "--start"), {})

    assert calls == [False, True]


def test_backup_files_are_named_by_stack_and_utc_time() -> None:
    moment = dt.datetime(2026, 11, 30, 4, 5, 6, tzinfo=dt.timezone(dt.timedelta(hours=3)))

    assert tasks.backup_file_name("prod", moment) == "lattice-prod-20261130T010506Z.dump"


def test_the_default_backup_directory_ignores_its_contents(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(tasks, "BACKUPS", tmp_path / "backups")

    tasks.prepare_backup_dir(tmp_path / "backups")
    tasks.prepare_backup_dir(tmp_path / "elsewhere")

    assert (tmp_path / "backups" / ".gitignore").read_text(encoding="utf-8").endswith("*\n")
    assert not (tmp_path / "elsewhere" / ".gitignore").exists()


def test_an_existing_backup_is_never_overwritten(tmp_path: Path) -> None:
    existing = tmp_path / "lattice.dump"
    existing.write_bytes(b"PGDMP old")
    stack = tasks.prod_stack(tmp_path / "prod.env", {})

    with pytest.raises(tasks.TaskError, match="never overwritten"):
        tasks.write_backup(stack, existing)
    assert existing.read_bytes() == b"PGDMP old"


def test_restore_refuses_without_confirmation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dump = tmp_path / "lattice.dump"
    dump.write_bytes(b"PGDMP")

    def no_commands(*_: object, **__: object) -> None:
        pytest.fail("restore ran a command without --yes")

    monkeypatch.setattr(tasks, "run", no_commands)
    monkeypatch.setattr(tasks, "capture", no_commands)

    with pytest.raises(tasks.TaskError, match="Run again with --yes"):
        tasks.restore(_args("restore", str(dump)), {})


def test_restore_rejects_a_file_that_is_not_a_dump(tmp_path: Path) -> None:
    other = tmp_path / "notes.txt"
    other.write_text("not a dump", encoding="utf-8")
    stack = tasks.prod_stack(tmp_path / "prod.env", {})

    with pytest.raises(tasks.TaskError, match="not a pg_dump custom-format archive"):
        tasks.restore_database(stack, other)


def test_fingerprints_are_parsed_and_compared_per_table() -> None:
    before = tasks.parse_fingerprint(
        "public.maps_map|2|abc\npublic.maps_node|5|def\nsequence public.s|7|-\n"
    )
    after = tasks.parse_fingerprint("public.maps_map|2|abc\npublic.maps_node|5|xyz\n")

    assert before["public.maps_node"] == (5, "def")
    assert tasks.compare_fingerprints(before, before) == []
    assert tasks.compare_fingerprints(before, after) == ["public.maps_node", "sequence public.s"]


def test_the_smoke_configuration_is_throwaway_and_production_shaped(tmp_path: Path) -> None:
    first = tasks.smoke_env_values(tmp_path)
    second = tasks.smoke_env_values(tmp_path)

    assert first["LATTICE_SECRET_KEY"] != second["LATTICE_SECRET_KEY"]
    assert len(first["LATTICE_SECRET_KEY"]) >= 50
    assert first["LATTICE_DB_PASSWORD"] != second["LATTICE_DB_PASSWORD"]
    assert first["LATTICE_PUBLIC_ORIGIN"].startswith("https://")
    assert first["LATTICE_EDGE_BIND"] == "127.0.0.1"
    # Never the defaults of a real production stack on the same host.
    assert first["LATTICE_EDGE_SUBNET"] != "172.31.240.0/29"
    assert first["LATTICE_EDGE_ADDRESS"] == tasks.SMOKE_EDGE_ADDRESS


def test_the_pem_bundle_is_split_into_certificate_and_key() -> None:
    bundle = (
        "-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n"
        "-----BEGIN PRIVATE KEY-----\nBBB\n-----END PRIVATE KEY-----\n"
    )

    certificate, key = tasks.split_pem(bundle)

    assert certificate == "-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n"
    assert key.startswith("-----BEGIN PRIVATE KEY-----")
    with pytest.raises(tasks.TaskError):
        tasks.split_pem("garbage")
