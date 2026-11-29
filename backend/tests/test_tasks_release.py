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


def test_restore_goes_through_a_staging_database_and_keeps_the_previous_one() -> None:
    script = tasks.PG_RESTORE

    assert script.startswith("set -eu\n")
    assert script.index('createdb "$staging"') < script.index("pg_restore")
    assert "--single-transaction --exit-on-error" in script
    assert script.index("pg_restore") < script.index('RENAME TO \\"$previous\\"')
    assert script.index('RENAME TO \\"$previous\\"') < script.index('RENAME TO \\"$db\\"')
    assert "ALLOW_CONNECTIONS false" in script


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
