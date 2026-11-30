# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Project task runner.

Usage: uv run tasks.py <target> [options]

Variables from a root ".env" file are exported to every command. Variables
already present in the environment take precedence. Set LATTICE_NODE_DIR to a
directory containing node and npm to use it ahead of the one on PATH.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import secrets
import shutil
import ssl
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import IO, Any

ROOT = Path(__file__).resolve().parent
BACKEND = ROOT / "backend"
FRONTEND = ROOT / "frontend"
CODEGEN = ROOT / "tools" / "codegen"
ENV_FILE = ROOT / ".env"

COMPOSE = ("docker", "compose", "-f", "compose.yaml", "--profile", "app")
DEPENDENCIES = ("db", "redis", "mailpit")
UV_BACKEND = ("uv", "run", "--directory", "backend")


class TaskError(Exception):
    """A command could not be run or exited with a non-zero status."""


def load_env_file(path: Path, env: dict[str, str]) -> None:
    """Add KEY=VALUE lines from path to env without overriding existing keys."""
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        # An empty value means "not set", so that tool defaults still apply.
        if value:
            env.setdefault(key.strip(), value)


def build_env() -> dict[str, str]:
    env = dict(os.environ)
    # uv sets this for "uv run tasks.py"; child uv runs must use their own project venv.
    env.pop("VIRTUAL_ENV", None)
    load_env_file(ENV_FILE, env)
    node_dir = env.get("LATTICE_NODE_DIR")
    if node_dir:
        env["PATH"] = node_dir + os.pathsep + env.get("PATH", "")
    return env


def isolated_backend_env(env: dict[str, str]) -> dict[str, str]:
    """Environment for tests and static analysis, independent of .env and shell.

    Every backend variable is set explicitly to the test stack, so a developer's
    .env or exported LATTICE_* values cannot point these runs at dev services.
    Only the configurable test stack ports are honoured. Variables with safe
    built-in defaults (LATTICE_EMAIL_*, LATTICE_FRONTEND_URL) are removed rather
    than set: the test settings use an in-memory mailer, and the backend tests
    assert those defaults.
    """
    kept = {
        key: value
        for key, value in env.items()
        if not key.startswith("LATTICE_") or key.startswith("LATTICE_TEST_")
    }
    kept.pop("DJANGO_SETTINGS_MODULE", None)
    db_port = env.get("LATTICE_TEST_DB_PORT", "55432")
    redis_port = env.get("LATTICE_TEST_REDIS_PORT", "56379")
    kept.update(
        {
            "DJANGO_SETTINGS_MODULE": "config.settings.test",
            "LATTICE_SECRET_KEY": "insecure-test-only-secret-key-not-used-anywhere-else",
            "LATTICE_DEBUG": "false",
            "LATTICE_ALLOWED_HOSTS": "testserver,localhost,127.0.0.1",
            "LATTICE_ALLOWED_ORIGINS": "http://localhost:4200",
            "LATTICE_DATABASE_URL": (
                f"postgresql://lattice:lattice-test-password@127.0.0.1:{db_port}/lattice"
            ),
            "LATTICE_REDIS_URL": f"redis://127.0.0.1:{redis_port}/0",
            "LATTICE_LOG_LEVEL": "WARNING",
        }
    )
    return kept


def run(
    command: Sequence[str],
    env: dict[str, str],
    cwd: Path = ROOT,
    *,
    stdin: IO[bytes] | None = None,
    stdout: IO[bytes] | None = None,
) -> None:
    # Resolve through PATH explicitly so that npm.cmd is found on Windows.
    executable = shutil.which(command[0], path=env.get("PATH"))
    if executable is None:
        raise TaskError(f"command not found: {command[0]}")
    printable = " ".join(command)
    location = "" if cwd == ROOT else f" (in {cwd.relative_to(ROOT).as_posix()})"
    print(f"$ {printable}{location}", flush=True)
    code = subprocess.run(
        [executable, *command[1:]],
        cwd=cwd,
        env=env,
        check=False,
        stdin=stdin,
        stdout=stdout,
    ).returncode
    if code != 0:
        raise TaskError(f"exit code {code}: {printable}{location}")


def run_status(
    command: Sequence[str], env: dict[str, str], *, stdin: IO[bytes] | None = None
) -> int:
    """Like run, but return the exit status instead of raising on a failure."""
    try:
        run(command, env, stdin=stdin)
    except TaskError as error:
        status = str(error).removeprefix("exit code ").split(":", 1)[0]
        if not status.lstrip("-").isdigit():
            raise
        return int(status)
    return 0


def capture(command: Sequence[str], env: dict[str, str], stdin: bytes = b"") -> str:
    """Run a command without echoing it and return its standard output."""
    executable = shutil.which(command[0], path=env.get("PATH"))
    if executable is None:
        raise TaskError(f"command not found: {command[0]}")
    result = subprocess.run(
        [executable, *command[1:]],
        cwd=ROOT,
        env=env,
        check=False,
        input=stdin,
        stdout=subprocess.PIPE,
    )
    if result.returncode != 0:
        raise TaskError(f"exit code {result.returncode}: {' '.join(command)}")
    return result.stdout.decode("utf-8", errors="replace")


def npm(script: str, env: dict[str, str], cwd: Path = FRONTEND) -> None:
    if not (cwd / "node_modules").is_dir():
        run(("npm", "ci"), env, cwd)
    run(("npm", "run", script), env, cwd)


def run_all(steps: Sequence[Callable[[], None]]) -> None:
    """Run every step, then fail if any of them failed."""
    failures: list[str] = []
    for step in steps:
        try:
            step()
        except TaskError as error:
            print(f"error: {error}", file=sys.stderr, flush=True)
            failures.append(str(error))
    if failures:
        raise TaskError(f"{len(failures)} of {len(steps)} steps failed")


def up(args: argparse.Namespace, env: dict[str, str]) -> None:
    command = [*COMPOSE, "up", "--detach", "--wait"]
    if args.deps_only:
        command.extend(DEPENDENCIES)
    else:
        command.append("--build")
    run(command, env)


def down(args: argparse.Namespace, env: dict[str, str]) -> None:
    command = [*COMPOSE, "down", "--remove-orphans"]
    if args.volumes:
        command.append("--volumes")
    run(command, env)


def migrate(_: argparse.Namespace, env: dict[str, str]) -> None:
    run((*UV_BACKEND, "python", "manage.py", "migrate", "--noinput"), env)


def edge(args: argparse.Namespace, env: dict[str, str]) -> None:
    """Build the test stack and check the nginx edge from the outside."""
    compose = ("docker", "compose", "-f", "compose.test.yaml")
    base = f"https://localhost:{env.get('LATTICE_TEST_EDGE_PORT', '58443')}"
    mailpit = f"http://127.0.0.1:{env.get('LATTICE_TEST_MAILPIT_UI_PORT', '58025')}"
    backend = f"http://127.0.0.1:{env.get('LATTICE_TEST_BACKEND_PORT', '58000')}"
    try:
        run((*compose, "up", "--detach", "--wait", "--build"), env)
        run_all(
            [
                lambda: run(
                    (sys.executable, "deploy/nginx/check_edge.py", "--base", base)
                    + ("--mailpit", mailpit, "--backend", backend),
                    env,
                ),
                lambda: run_browser_check(base, env),
                # A throwaway container of the freshly built edge image whose
                # upstream refuses connections: no query string in its logs.
                lambda: run(
                    (sys.executable, "deploy/nginx/check_edge_logs.py")
                    + ("--image", "lattice-edge:test"),
                    env,
                ),
            ]
        )
    finally:
        if not args.keep:
            run((*compose, "down", "--volumes", "--remove-orphans"), env)


def e2e_fullstack(args: argparse.Namespace, env: dict[str, str]) -> None:
    """Run the headless full-stack tests against the test stack through the nginx edge."""
    compose = ("docker", "compose", "-f", "compose.test.yaml")
    port = env.get("LATTICE_TEST_EDGE_PORT", "58443")
    mailpit_port = env.get("LATTICE_TEST_MAILPIT_UI_PORT", "58025")
    test_env = {
        **env,
        "E2E_BASE_URL": f"https://localhost:{port}",
        "E2E_MAILPIT_URL": f"http://127.0.0.1:{mailpit_port}",
    }
    try:
        run((*compose, "up", "--detach", "--wait", "--build"), env)
        if not (FRONTEND / "node_modules").is_dir():
            run(("npm", "ci"), env, FRONTEND)
        run(
            (
                "npx",
                "playwright",
                "test",
                "-c",
                "playwright.fullstack.config.ts",
                *args.tests,
            ),
            test_env,
            FRONTEND,
        )
    finally:
        if not args.keep:
            run((*compose, "down", "--volumes", "--remove-orphans"), env)


def run_browser_check(base: str, env: dict[str, str]) -> None:
    if not (FRONTEND / "node_modules").is_dir():
        run(("npm", "ci"), env, FRONTEND)
    run(("node", "deploy/nginx/check-csp.mjs", base), env)


def seed(args: argparse.Namespace, env: dict[str, str]) -> None:
    """Create the demo accounts, workspace and maps in the development database.

    Always runs with the development settings, ignoring any DJANGO_SETTINGS_MODULE
    from the shell or .env, and never passes --allow-production, so the command's
    own production refusal cannot be bypassed from here. Idempotent.
    """
    seed_env = {**env, "DJANGO_SETTINGS_MODULE": "config.settings.dev"}
    command = [*UV_BACKEND, "python", "manage.py", "seed_demo"]
    if args.password:
        command.extend(["--password", args.password])
    run(command, seed_env)


# The published demo credentials of backend/apps/maps/demo.py (local use only).
DEMO_PASSWORD = "lattice-demo-password"
DEMO_ACCOUNTS = (
    ("owner", "demo-owner@example.com"),
    ("editor", "demo-editor@example.com"),
    ("viewer", "demo-viewer@example.com"),
)


def demo(args: argparse.Namespace, env: dict[str, str]) -> None:
    """Start the development stack, seed the demo data and serve the app.

    Seeding runs inside the backend container with the stack's own development
    settings, so no .env is needed and the command's production refusal stays in
    force. The Angular development server then runs in the foreground until it is
    interrupted; the stack keeps running until `tasks.py down`.
    """
    run((*COMPOSE, "up", "--detach", "--wait", "--build"), env)
    command = [*COMPOSE, "exec", "-T", "backend", "python", "manage.py", "seed_demo"]
    if args.password:
        command.extend(["--password", args.password])
    run(command, env)
    mailpit = env.get("LATTICE_MAILPIT_UI_PORT", "8025")
    password = "the --password value" if args.password else DEMO_PASSWORD
    print("\nLattice demo (local use only)", flush=True)
    print("  app:      http://localhost:4200", flush=True)
    print(f"  mailpit:  http://localhost:{mailpit}", flush=True)
    for role, email in DEMO_ACCOUNTS:
        print(f"  {role + ':':9} {email}", flush=True)
    print(f"  password: {password}", flush=True)
    print("Stop the stack with: uv run tasks.py down\n", flush=True)
    if args.no_serve:
        return
    if not (FRONTEND / "node_modules").is_dir():
        run(("npm", "ci"), env, FRONTEND)
    run(("npm", "run", "start"), env, FRONTEND)


def lint(_: argparse.Namespace, env: dict[str, str]) -> None:
    run_all(
        [
            lambda: run((*UV_BACKEND, "ruff", "check", "."), env),
            lambda: run((*UV_BACKEND, "ruff", "format", "--check", "."), env),
            lambda: npm("lint", env),
            lambda: npm("format:check", env),
        ]
    )


def typecheck(_: argparse.Namespace, env: dict[str, str]) -> None:
    backend_env = isolated_backend_env(env)
    run_all(
        [
            lambda: run((*UV_BACKEND, "mypy", "."), backend_env),
            lambda: npm("typecheck", env),
            lambda: npm("typecheck", env, CODEGEN),
        ]
    )


def test(_: argparse.Namespace, env: dict[str, str]) -> None:
    backend_env = isolated_backend_env(env)
    run_all(
        [
            lambda: run((*UV_BACKEND, "pytest"), backend_env),
            lambda: npm("test", env),
            lambda: npm("test:browser", env),
            lambda: npm("test", env, CODEGEN),
        ]
    )


def e2e(_: argparse.Namespace, env: dict[str, str]) -> None:
    npm("e2e", env)


def bench(args: argparse.Namespace, env: dict[str, str]) -> None:
    """Measure the performance budgets (docs/performance.md) and fail when one is missed.

    The layout benchmark and the bundle check run on this machine. The server
    benchmark starts its own throwaway PostgreSQL and Redis containers (docker)
    on free loopback ports outside the test stack's ports, unless the extra
    arguments point it at a running server with --base-url.
    """

    def bundle() -> None:
        # The check reads the stats of this build, so it only runs after a good one.
        npm("build:stats", env)
        npm("bundle:check", env)

    steps: list[Callable[[], None]] = []
    if not args.server_only:
        steps += [lambda: npm("bench", env), bundle]
    extra = list(args.bench_args)
    if extra[:1] == ["--"]:
        extra = extra[1:]
    if not args.frontend_only:
        steps.append(
            lambda: run(
                (
                    *UV_BACKEND,
                    "python",
                    "scripts/bench_operations.py",
                    "--enforce-budgets",
                    *extra,
                ),
                env,
            )
        )
    run_all(steps)


# Schema generation only imports the code, so it needs syntactically valid
# settings but no running services and no real secrets.
SCHEMA_ENV = {
    "LATTICE_SECRET_KEY": "schema-generation-only-secret-key-not-used-at-runtime",
    "LATTICE_ALLOWED_HOSTS": "localhost",
    "LATTICE_DATABASE_URL": "postgresql://schema:schema@localhost:5432/schema",
    "LATTICE_REDIS_URL": "redis://localhost:6379/0",
}


def openapi(_: argparse.Namespace, env: dict[str, str]) -> None:
    env = {**SCHEMA_ENV, **env}
    # Sequential on purpose: code generation reads the schema written first.
    run(
        (
            *UV_BACKEND,
            "python",
            "manage.py",
            "spectacular",
            "--validate",
            "--fail-on-warn",
            "--file",
            "../contracts/openapi.yaml",
        ),
        env,
    )
    run((*UV_BACKEND, "python", "manage.py", "export_shared_types"), env)
    npm("generate", env, CODEGEN)


# ---------------------------------------------------------------- release
# Backup, restore and the production smoke run (docs/operations.md).

PROD_COMPOSE_FILE = "compose.prod.yaml"
PROD_ENV_FILE = ROOT / ".env.prod"
BACKUPS = ROOT / "backups"
APP_SERVICES = ("backend", "worker", "beat")
DUMP_MAGIC = b"PGDMP"

# These scripts run inside the db container, which knows its own database and
# user and needs no password on its local socket: no credential appears on a
# host command line.
PG_DUMP = (
    'exec pg_dump --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --format=custom'
)
PG_LIST = 'pg_restore --list > /dev/null && echo "dump is readable"'
# Database names are restricted, so the derived names below are distinct and
# stay within PostgreSQL's 63-byte identifier limit (40 + "_pre_" + 14 digits).
NAME_CHECK = """case "$POSTGRES_DB" in
  "" | [!a-z_]* | *[!a-z0-9_]*)
    echo "restore: unsupported database name (expected [a-z_][a-z0-9_]*)" >&2
    exit 2 ;;
esac
if [ "${#POSTGRES_DB}" -gt 40 ]; then
  echo "restore: database name longer than 40 characters" >&2
  exit 2
fi
"""
# Runs before any service is stopped: the name is usable, the dump readable.
PG_PREFLIGHT = NAME_CHECK + PG_LIST
# 1. Restore into a staging database of this invocation only
#    (<name>_restore_<UTC time>; createdb refuses a name that exists), in one
#    transaction. On failure only that copy is dropped; the live database is
#    untouched.
# 2. Swap in ONE transaction: close the live database to connections, rename it
#    to <name>_pre_<UTC time> and the staging copy to <name>. Recovery copies
#    are never dropped. psql quotes every name (:"v" identifiers, :'v' literals).
# 3. If the swap reports an error, the COMMIT may still have happened (the
#    connection or its answer was lost). A fresh connection then looks up the
#    staging copy by OID: renamed to <name> means swapped, still under its
#    staging name means not swapped, no answer means unknown.
# Exit status: 0 restored, RESTORE_UNCHANGED (3) live database unchanged,
# RESTORE_UNKNOWN (4) outcome unknown, 2 unsupported name.
RESTORE_UNCHANGED = 3
RESTORE_UNKNOWN = 4
PG_RESTORE = (
    "set -u\n"
    + NAME_CHECK
    # Raw string: the backslashes belong to the shell and to psql.
    + r"""db="$POSTGRES_DB"
stamp="$(date -u +%Y%m%d%H%M%S)"
staging="${db}_restore_${stamp}"
previous="${db}_pre_${stamp}"
export PGUSER="$POSTGRES_USER"
q() {
  psql --no-psqlrc -v ON_ERROR_STOP=1 --quiet --tuples-only --no-align --dbname postgres \
    -v db="$db" -v staging="$staging" -v previous="$previous" "$@"
}
unchanged() {
  echo "restore: FAILED before the swap; the live database $db is unchanged" >&2
  exit 3
}
drop_staging() {
  dropdb --force -- "$staging" || echo "restore: drop the staging copy $staging by hand" >&2
}
createdb -- "$staging" || unchanged
pg_restore --dbname "$staging" --no-owner --no-privileges --single-transaction --exit-on-error \
  || { drop_staging; unchanged; }
oid="$(q <<'SQL'
SELECT oid FROM pg_database WHERE datname = :'staging';
SQL
)" || { drop_staging; unchanged; }
if ! q <<'SQL'
SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db') AS live \gset
BEGIN;
\if :live
ALTER DATABASE :"db" WITH ALLOW_CONNECTIONS false;
SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity
  WHERE datname = :'db' AND pid <> pg_backend_pid() \g /dev/null
ALTER DATABASE :"db" RENAME TO :"previous";
\endif
ALTER DATABASE :"staging" RENAME TO :"db";
COMMIT;
SQL
then
  now="$(q -v oid="$oid" <<'SQL'
SELECT datname FROM pg_database WHERE oid = :'oid';
SQL
)" || now=""
  if [ "$now" = "$db" ]; then
    echo "restore: the swap committed although psql reported an error" >&2
  elif [ "$now" = "$staging" ]; then
    drop_staging
    unchanged
  else
    echo "restore: UNKNOWN whether the swap committed (staging OID $oid);" \
      "check pg_database by hand and do not start the application" >&2
    exit 4
  fi
fi
echo "restore: $db replaced; the replaced database is $previous (connections disabled)"
q <<'SQL' || true
SELECT 'restore: recovery copies kept: ' || string_agg(datname, ' ' ORDER BY datname)
  FROM pg_database WHERE starts_with(datname, :'db' || '_pre_');
SQL
"""
)
PSQL = (
    "exec psql --no-psqlrc -v ON_ERROR_STOP=1 --quiet --no-align --tuples-only "
    '--field-separator "|" --username "$POSTGRES_USER" --dbname "$POSTGRES_DB"'
)
# Row count and an order-independent checksum of every table, plus every
# sequence position: equal fingerprints mean equal database content.
FINGERPRINT_SQL = b"""SELECT format(
  'SELECT %L, count(*), coalesce(md5(string_agg(t::text, chr(10) ORDER BY t::text)), %L) '
  'FROM %I.%I AS t',
  schemaname || '.' || tablename, '-', schemaname, tablename)
FROM pg_tables
WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
ORDER BY schemaname, tablename
\\gexec
SELECT 'sequence ' || schemaname || '.' || sequencename, coalesce(last_value, 0), '-'
FROM pg_sequences ORDER BY 1;
"""


@dataclass(frozen=True)
class Stack:
    """A compose stack whose database the release targets operate on."""

    label: str
    compose: tuple[str, ...]
    env: Mapping[str, str]

    def exec_db(self, script: str) -> tuple[str, ...]:
        return (*self.compose, "exec", "-T", "db", "sh", "-c", script)


def compose_env(env: Mapping[str, str]) -> dict[str, str]:
    """Environment for production compose commands: the env file is the only source.

    LATTICE_* values from a developer's .env or shell would otherwise override
    the production env file during compose interpolation, and COMPOSE_* values
    could point the command at another project or file.
    """
    return {
        key: value
        for key, value in env.items()
        if not key.startswith(("LATTICE_", "COMPOSE_"))
    }


def prod_stack(
    env_file: Path, env: Mapping[str, str], project: str | None = None
) -> Stack:
    compose = ["docker", "compose", "-f", PROD_COMPOSE_FILE]
    compose += ["--env-file", str(env_file)]
    if project:
        compose += ["--project-name", project]
    return Stack("prod", tuple(compose), compose_env(env))


def select_stack(args: argparse.Namespace, env: dict[str, str]) -> Stack:
    if args.stack == "dev":
        return Stack("dev", COMPOSE, env)
    env_file = Path(args.env_file) if args.env_file else PROD_ENV_FILE
    if not env_file.is_file():
        raise TaskError(
            f"{env_file} not found: copy deploy/prod.env.example to .env.prod "
            "(or pass --env-file), or use --stack dev"
        )
    return prod_stack(env_file, env)


def backup_file_name(label: str, now: dt.datetime) -> str:
    return f"lattice-{label}-{now.astimezone(dt.UTC):%Y%m%dT%H%M%SZ}.dump"


def prepare_backup_dir(directory: Path) -> None:
    """Create the directory; the default one keeps its contents out of git."""
    directory.mkdir(parents=True, exist_ok=True)
    if directory.resolve() == BACKUPS.resolve():
        ignore = directory / ".gitignore"
        if not ignore.exists():
            ignore.write_text(
                "# Database dumps never go into git.\n*\n", encoding="utf-8"
            )


def check_dump_header(path: Path) -> None:
    with path.open("rb") as handle:
        if handle.read(len(DUMP_MAGIC)) != DUMP_MAGIC:
            raise TaskError(f"{path} is not a pg_dump custom-format archive")


def write_backup(stack: Stack, output: Path) -> Path:
    """Dump the stack's database to output (custom format) and verify the dump."""
    if output.exists():
        raise TaskError(f"{output} already exists; backups are never overwritten")
    prepare_backup_dir(output.parent)
    partial = output.with_name(output.name + ".partial")
    env = dict(stack.env)
    try:
        with partial.open("wb") as handle:
            run(stack.exec_db(PG_DUMP), env, stdout=handle)
        check_dump_header(partial)
        with partial.open("rb") as handle:
            run(stack.exec_db(PG_LIST), env, stdin=handle)
    except BaseException:
        partial.unlink(missing_ok=True)
        raise
    partial.replace(output)
    print(f"backup written: {output} ({output.stat().st_size} bytes)", flush=True)
    return output


def running_services(stack: Stack) -> list[str]:
    command = (*stack.compose, "ps", "--services", "--status", "running")
    output = capture(command, dict(stack.env))
    return [line.strip() for line in output.splitlines() if line.strip()]


def restore_database(stack: Stack, dump: Path, *, start: bool = False) -> None:
    """Replace the stack's database with the dump.

    The application services are stopped first and are started again only with
    ``start`` after a complete success. By default they stay stopped, so that a
    rollback can select the previous release before anything runs (and before
    its ``migrate`` dependency touches the restored database). Any failure
    leaves them stopped and says which database is live.
    """
    check_dump_header(dump)
    env = dict(stack.env)
    with dump.open("rb") as handle:
        run(stack.exec_db(PG_PREFLIGHT), env, stdin=handle)
    running = running_services(stack)
    stopped = [name for name in APP_SERVICES if name in running]
    start_command = " ".join((*stack.compose, "up", "--detach", "--wait", *stopped))
    if stopped:
        run((*stack.compose, "stop", *stopped), env)
    with dump.open("rb") as handle:
        status = run_status(stack.exec_db(PG_RESTORE), env, stdin=handle)
    if status in (2, RESTORE_UNCHANGED):
        raise TaskError(
            "restore failed before the swap: the live database is unchanged. Stopped "
            f"services stay stopped; start them with: {start_command}"
        )
    if status != 0:
        # The script's own "unknown", or the exec stream itself broke.
        databases = " ".join(
            (*stack.compose, "exec", "db", "psql", "-U", "<user>", "-l")
        )
        raise TaskError(
            f"UNKNOWN whether the restored database is live (exit {status}); do not "
            "start the application. Look up the current database names in "
            f"pg_database ({databases}), then flush Redis and start: {start_command}"
        )
    # Throttles, tickets, presence and queued tasks describe the replaced state.
    if "redis" in running:
        try:
            run((*stack.compose, "exec", "-T", "redis", "redis-cli", "FLUSHALL"), env)
        except TaskError as error:
            raise TaskError(
                f"{error}\nthe database was restored, but Redis was not flushed. Flush "
                f"it (redis-cli FLUSHALL) before starting: {start_command}"
            ) from None
    if not stopped:
        return
    if start:
        try:
            run((*stack.compose, "up", "--detach", "--wait", *stopped), env)
        except TaskError as error:
            up = [name for name in stopped if name in running_services(stack)]
            down = [name for name in stopped if name not in up]
            raise TaskError(
                f"{error}\nthe database was restored, but starting failed; "
                f"running: {', '.join(up) or 'none'}; "
                f"not running: {', '.join(down) or 'none'}"
            ) from None
    else:
        print(
            f"restore done; the application is stopped. Start it with:\n  {start_command}"
        )


def backup(args: argparse.Namespace, env: dict[str, str]) -> None:
    """Write a pg_dump (custom format) of the stack's database."""
    stack = select_stack(args, env)
    if args.output:
        output = Path(args.output)
    else:
        output = BACKUPS / backup_file_name(stack.label, dt.datetime.now(dt.UTC))
    write_backup(stack, output)


def restore(args: argparse.Namespace, env: dict[str, str]) -> None:
    """Replace the stack's database with a dump written by the backup target."""
    dump = Path(args.input)
    if not dump.is_file():
        raise TaskError(f"{dump} not found")
    if not args.yes:
        raise TaskError(
            f"restore REPLACES the {args.stack} database with {dump}; the application "
            "services are stopped and Redis is flushed. Run again with --yes."
        )
    restore_database(select_stack(args, env), dump, start=args.start)


def parse_fingerprint(output: str) -> dict[str, tuple[int, str]]:
    rows: dict[str, tuple[int, str]] = {}
    for line in output.splitlines():
        if line.strip():
            name, count, digest = line.rsplit("|", 2)
            rows[name] = (int(count), digest)
    return rows


def fingerprint(stack: Stack) -> dict[str, tuple[int, str]]:
    return parse_fingerprint(
        capture(stack.exec_db(PSQL), dict(stack.env), FINGERPRINT_SQL)
    )


def compare_fingerprints(
    before: Mapping[str, tuple[int, str]], after: Mapping[str, tuple[int, str]]
) -> list[str]:
    """Return the tables and sequences whose content differs."""
    names = before.keys() | after.keys()
    return sorted(name for name in names if before.get(name) != after.get(name))


# ---------------------------------------------------------------- prod smoke

SMOKE_PROJECT = "lattice-prod-smoke"
SMOKE_HTTPS_PORT = 59443
SMOKE_HTTP_PORT = 59080
SMOKE_WEB_WORKERS = 3
# Its own subnet, so the smoke run never collides with a real stack on the host.
SMOKE_EDGE_SUBNET = "172.31.241.0/29"
SMOKE_EDGE_IP_RANGE = "172.31.241.4/30"
SMOKE_EDGE_ADDRESS = "172.31.241.2"
DEMO_OWNER = "demo-owner@example.com"
NON_ROOT_SERVICES = ("db", "redis", "backend", "worker", "beat", "edge")
CERT_SCRIPT = (
    "openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes "
    '-days 1 -subj "/CN=localhost" '
    '-addext "subjectAltName=DNS:localhost,IP:127.0.0.1" '
    "-keyout /tmp/tls.key -out /tmp/tls.crt 2>/dev/null "
    "&& cat /tmp/tls.crt /tmp/tls.key"
)
# Counts uvicorn's worker processes (multiprocessing spawn children) and prints
# the server's own command line.
WORKER_PROBE = """
import os, pathlib
count = 0
for proc in pathlib.Path("/proc").iterdir():
    if not proc.name.isdigit() or int(proc.name) == os.getpid():
        continue
    try:
        if b"spawn_main" in (proc / "cmdline").read_bytes():
            count += 1
    except OSError:
        pass
print(count)
print(pathlib.Path("/proc/1/cmdline").read_bytes().replace(bytes(1), b" ").decode())
"""


def smoke_env_values(tls_dir: Path) -> dict[str, str]:
    """Throwaway production configuration for the smoke run, never reused."""
    return {
        "LATTICE_IMAGE_TAG": "smoke",
        "LATTICE_SECRET_KEY": secrets.token_urlsafe(64),
        "LATTICE_DB_PASSWORD": secrets.token_hex(24),
        "LATTICE_ALLOWED_HOSTS": "localhost",
        "LATTICE_PUBLIC_ORIGIN": f"https://localhost:{SMOKE_HTTPS_PORT}",
        # Refused at once inside the worker: mail is queued, never delivered.
        "LATTICE_EMAIL_URL": "smtp://127.0.0.1:25",
        "LATTICE_EMAIL_FROM": "Lattice <no-reply@example.com>",
        "LATTICE_TLS_DIR": str(tls_dir),
        "LATTICE_EDGE_BIND": "127.0.0.1",
        "LATTICE_HTTPS_PORT": str(SMOKE_HTTPS_PORT),
        "LATTICE_HTTP_PORT": str(SMOKE_HTTP_PORT),
        "LATTICE_EDGE_SUBNET": SMOKE_EDGE_SUBNET,
        "LATTICE_EDGE_IP_RANGE": SMOKE_EDGE_IP_RANGE,
        "LATTICE_EDGE_ADDRESS": SMOKE_EDGE_ADDRESS,
        "LATTICE_WEB_WORKERS": str(SMOKE_WEB_WORKERS),
    }


def split_pem(text: str) -> tuple[str, str]:
    """Return the certificate block and the private key block of a PEM bundle."""
    blocks: dict[str, str] = {}
    current: list[str] = []
    for line in text.splitlines():
        current.append(line)
        if line.startswith("-----END "):
            kind = line.removeprefix("-----END ").rstrip("-")
            blocks[kind] = "\n".join(current) + "\n"
            current = []
    if "CERTIFICATE" not in blocks or "PRIVATE KEY" not in blocks:
        raise TaskError("could not generate the throwaway certificate")
    return blocks["CERTIFICATE"], blocks["PRIVATE KEY"]


def make_throwaway_certificate(tls_dir: Path, env: dict[str, str]) -> None:
    # openssl from the stack's own PostgreSQL image; the container is removed.
    command = ("docker", "run", "--rm", "--entrypoint", "sh", "postgres:19.0")
    certificate, key = split_pem(capture((*command, "-c", CERT_SCRIPT), env))
    tls_dir.mkdir(parents=True)
    tls_dir.chmod(0o755)
    for name, content in (("tls.crt", certificate), ("tls.key", key)):
        path = tls_dir / name
        path.write_text(content, encoding="ascii", newline="\n")
        # Readable by the edge's nginx user; a throwaway key in a temp directory.
        path.chmod(0o644)


class Api:
    """Minimal JSON client for the edge (the smoke certificate is self-signed)."""

    def __init__(self, base: str) -> None:
        self.base = base
        self.context = ssl.create_default_context()
        self.context.check_hostname = False
        self.context.verify_mode = ssl.CERT_NONE
        self.token = ""

    def call(self, method: str, path: str, payload: object = None) -> tuple[int, Any]:
        headers = {"Content-Type": "application/json", "Origin": self.base}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        body = json.dumps(payload).encode() if payload is not None else None
        request = urllib.request.Request(
            self.base + path, data=body, method=method, headers=headers
        )
        try:
            with urllib.request.urlopen(
                request, timeout=20, context=self.context
            ) as response:
                return response.status, json.loads(response.read() or b"null")
        except urllib.error.HTTPError as error:
            return error.code, None

    def log_in(self, email: str, password: str) -> None:
        credentials = {"email": email, "password": password}
        status, data = self.call("POST", "/api/v1/auth/login/", credentials)
        if status != 200 or not data or not data.get("access"):
            raise TaskError(f"login as {email} through the edge failed: {status}")
        self.token = data["access"]

    def get(self, path: str) -> Any:
        status, data = self.call("GET", path)
        if status != 200:
            raise TaskError(f"GET {path} through the edge failed: {status}")
        return data

    def map_snapshots(self) -> dict[str, Any]:
        snapshots: dict[str, Any] = {}
        for workspace in self.get("/api/v1/workspaces/")["results"]:
            maps = self.get(f"/api/v1/workspaces/{workspace['slug']}/maps/")
            for item in maps["results"]:
                snapshots[item["id"]] = self.get(f"/api/v1/maps/{item['id']}/snapshot/")
        return snapshots


def backup_round_trip(stack: Stack, project: str, base: str, work: Path) -> None:
    """Seed, back up, destroy the database volume, restore and compare content."""
    env = dict(stack.env)
    password = "smoke-" + secrets.token_hex(12)
    # Throwaway stack only: the demo accounts get a random password.
    seed = (*stack.compose, "exec", "-T", "backend", "python", "manage.py")
    run((*seed, "seed_demo", "--allow-production", "--password", password), env)
    api = Api(base)
    api.log_in(DEMO_OWNER, password)
    snapshots = api.map_snapshots()
    nodes = sum(len(snapshot["nodes"]) for snapshot in snapshots.values())
    print(
        f"before: {len(snapshots)} maps, {nodes} nodes served by the edge", flush=True
    )

    # Quiesce the writers so that the fingerprint and the dump see one state.
    run((*stack.compose, "stop", *APP_SERVICES), env)
    before = fingerprint(stack)
    dump = write_backup(
        stack, work / backup_file_name("smoke", dt.datetime.now(dt.UTC))
    )

    # Destroy: remove the database container and its volume, start an empty one.
    run((*stack.compose, "rm", "--stop", "--force", "db"), env)
    run(("docker", "volume", "rm", f"{project}_pgdata"), env)
    run((*stack.compose, "up", "--detach", "--wait", "db"), env)
    if fingerprint(stack):
        raise TaskError("the recreated database is not empty")
    print("database volume destroyed and recreated empty", flush=True)

    restore_database(stack, dump)
    after = fingerprint(stack)
    differences = compare_fingerprints(before, after)
    if differences:
        raise TaskError("restored content differs: " + ", ".join(differences))
    tables = {
        name: row for name, row in before.items() if not name.startswith("sequence ")
    }
    rows = sum(count for count, _ in tables.values())
    print(
        f"restored content is identical: {len(tables)} tables, {rows} rows, "
        f"{len(before) - len(tables)} sequences (row counts and md5 checksums)",
        flush=True,
    )
    for name, (count, digest) in tables.items():
        if count:
            print(f"  {name}: {count} rows, md5 {digest}", flush=True)

    # Failure path: a dump with its last data block cut off passes the
    # preflight (the table of contents is intact), fails in the staging
    # restore and must leave the live database exactly as it was.
    truncated = work / "truncated.dump"
    truncated.write_bytes(dump.read_bytes()[:-64])
    try:
        restore_database(stack, truncated)
    except TaskError as error:
        if "the live database is unchanged" not in str(error):
            raise TaskError(f"the truncated dump failed elsewhere: {error}") from None
        print("truncated dump: the staging restore failed as expected", flush=True)
    else:
        raise TaskError("a truncated dump was restored")
    if compare_fingerprints(before, fingerprint(stack)):
        raise TaskError("a failed restore changed the live database")
    print("after the failed restore the live database is unchanged", flush=True)

    run((*stack.compose, "up", "--detach", "--wait"), env)
    api = Api(base)
    api.log_in(DEMO_OWNER, password)
    if api.map_snapshots() != snapshots:
        raise TaskError("the restored stack serves different map snapshots")
    print(
        f"after restore: the same {len(snapshots)} map snapshots are served", flush=True
    )


def check_processes(stack: Stack, expected_workers: int) -> None:
    """Every service runs as a non-root user; the backend runs N uvicorn workers."""
    env = dict(stack.env)
    table = "table {{.Service}}\t{{.Image}}\t{{.Status}}"
    run((*stack.compose, "ps", "--format", table), env)
    run((*stack.compose, "top", "backend", "edge"), env)
    problems: list[str] = []
    for service in NON_ROOT_SERVICES:
        status = capture(
            (*stack.compose, "exec", "-T", service, "cat", "/proc/1/status"), env
        )
        uid_line = next(line for line in status.splitlines() if line.startswith("Uid:"))
        uid = uid_line.split()[2]
        print(f"  {service:8} pid 1 runs as uid {uid}", flush=True)
        if uid == "0":
            problems.append(f"{service} runs as root")
    probe = capture(
        (*stack.compose, "exec", "-T", "backend", "python", "-c", WORKER_PROBE), env
    )
    count, _, command_line = probe.strip().partition("\n")
    print(f"  backend  {count} uvicorn worker processes", flush=True)
    print(f"  backend  pid 1: {command_line.strip()}", flush=True)
    if int(count) != expected_workers:
        problems.append(f"expected {expected_workers} uvicorn workers, found {count}")
    if f"--forwarded-allow-ips {SMOKE_EDGE_ADDRESS} " not in command_line:
        problems.append("uvicorn does not trust exactly the edge address")
    if problems:
        raise TaskError("; ".join(problems))


def leftovers(project: str, env: dict[str, str]) -> list[str]:
    label = f"label=com.docker.compose.project={project}"
    found: list[str] = []
    for kind, extra in (("container", ("--all",)), ("volume", ()), ("network", ())):
        listed = capture(
            ("docker", kind, "ls", *extra, "--quiet", "--filter", label), env
        )
        found += [f"{kind} {item}" for item in listed.split()]
    return found


def prod_smoke(args: argparse.Namespace, env: dict[str, str]) -> None:
    """Build and start compose.prod.yaml with throwaway values, check it, remove it."""
    work = Path(tempfile.mkdtemp(prefix="lattice-prod-smoke-"))
    tls_dir = work / "tls"
    base = f"https://localhost:{SMOKE_HTTPS_PORT}"
    clean = compose_env(env)
    try:
        make_throwaway_certificate(tls_dir, clean)
        env_file = work / "smoke.env"
        values = smoke_env_values(tls_dir)
        env_file.write_text(
            "".join(f"{key}={value}\n" for key, value in values.items()),
            encoding="utf-8",
        )
        stack = prod_stack(env_file, env, SMOKE_PROJECT)
        edge_check = (sys.executable, "deploy/nginx/check_edge.py", "--base", base)
        manage = (*stack.compose, "exec", "-T", "backend", "python", "manage.py")
        try:
            if not args.no_build:
                run((*stack.compose, "build"), clean)
            run((*stack.compose, "up", "--detach", "--wait"), clean)
            steps: list[Callable[[], None]] = [
                lambda: run(edge_check, clean),
                lambda: check_processes(stack, SMOKE_WEB_WORKERS),
                lambda: run(
                    (*manage, "check", "--deploy", "--fail-level", "WARNING"), clean
                ),
            ]
            if args.browser:
                steps.append(lambda: run_browser_check(base, env))
            run_all(steps)
            backup_round_trip(stack, SMOKE_PROJECT, base, work)
        except TaskError:
            run((*stack.compose, "logs", "--no-color", "--tail", "80"), clean)
            raise
        finally:
            if not args.keep:
                run((*stack.compose, "down", "--volumes", "--remove-orphans"), clean)
        if not args.keep:
            left = leftovers(SMOKE_PROJECT, clean)
            if left:
                raise TaskError("left behind: " + ", ".join(left))
            print(
                f"cleanup: no containers, volumes or networks of {SMOKE_PROJECT} left",
                flush=True,
            )
    finally:
        if not args.keep:
            shutil.rmtree(work, ignore_errors=True)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="tasks.py", description="Project task runner."
    )
    targets = parser.add_subparsers(dest="target", required=True, metavar="target")

    def add(
        name: str,
        handler: Callable[[argparse.Namespace, dict[str, str]], None],
        summary: str,
    ) -> argparse.ArgumentParser:
        sub = targets.add_parser(name, help=summary, description=summary)
        sub.set_defaults(handler=handler)
        return sub

    up_parser = add(
        "up", up, "Start the development stack and wait until it is healthy."
    )
    up_parser.add_argument(
        "--deps-only",
        action="store_true",
        help="start only db, redis and mailpit",
    )
    down_parser = add("down", down, "Stop the development stack.")
    down_parser.add_argument(
        "--volumes",
        action="store_true",
        help="also delete the data volumes",
    )
    add("migrate", migrate, "Apply database migrations to the development database.")
    edge_parser = add(
        "edge",
        edge,
        "Build the test stack and check headers, CSP and routing of the nginx edge.",
    )
    edge_parser.add_argument(
        "--keep", action="store_true", help="leave the stack running"
    )
    full_parser = add(
        "e2e-fullstack",
        e2e_fullstack,
        "Run the full-stack browser tests against the test stack through the nginx edge.",
    )
    full_parser.add_argument(
        "--keep", action="store_true", help="leave the stack running"
    )
    full_parser.add_argument(
        "tests", nargs="*", help="optional Playwright test filters"
    )
    seed_parser = add(
        "seed",
        seed,
        "Create demo accounts, a workspace and maps in the development database.",
    )
    seed_parser.add_argument("--password", help="password for the demo accounts")
    demo_parser = add(
        "demo",
        demo,
        "Start the development stack, seed the demo data and serve the app on port 4200.",
    )
    demo_parser.add_argument("--password", help="password for the demo accounts")
    demo_parser.add_argument(
        "--no-serve",
        action="store_true",
        help="only start and seed the stack; do not run the Angular development server",
    )
    add("lint", lint, "Lint and check formatting for backend and frontend.")
    add("typecheck", typecheck, "Type-check backend, frontend and codegen.")
    add(
        "test",
        test,
        "Run backend, frontend and codegen tests (needs the test stack: compose.test.yaml).",
    )
    add("e2e", e2e, "Run the headless end-to-end smoke test.")
    bench_parser = add(
        "bench",
        bench,
        "Measure the performance budgets: layout, initial bundle and server (needs docker).",
    )
    only = bench_parser.add_mutually_exclusive_group()
    only.add_argument(
        "--frontend-only",
        action="store_true",
        help="only the layout benchmark and the bundle check",
    )
    only.add_argument(
        "--server-only", action="store_true", help="only scripts/bench_operations.py"
    )
    bench_parser.add_argument(
        "bench_args",
        nargs=argparse.REMAINDER,
        metavar="...",
        help="extra arguments for bench_operations.py after -- (paths relative to backend/)",
    )
    add(
        "openapi", openapi, "Regenerate the OpenAPI schema and the generated API types."
    )

    def add_stack_options(sub: argparse.ArgumentParser) -> None:
        sub.add_argument(
            "--stack",
            choices=("prod", "dev"),
            default="prod",
            help="prod: compose.prod.yaml with its env file (default); dev: compose.yaml",
        )
        sub.add_argument(
            "--env-file", help="production env file (default: .env.prod at the root)"
        )

    backup_parser = add(
        "backup",
        backup,
        "Write a pg_dump (custom format) of the stack's database to backups/.",
    )
    add_stack_options(backup_parser)
    backup_parser.add_argument(
        "--output",
        help="dump file to write (default: backups/lattice-<stack>-<UTC time>.dump)",
    )
    restore_parser = add(
        "restore", restore, "Replace the stack's database with a dump (needs --yes)."
    )
    add_stack_options(restore_parser)
    restore_parser.add_argument("input", help="dump file written by the backup target")
    restore_parser.add_argument(
        "--yes", action="store_true", help="confirm that the database is replaced"
    )
    restore_parser.add_argument(
        "--start",
        action="store_true",
        help="start the stopped services again after a successful restore "
        "(default: leave them stopped, e.g. to select the previous release first)",
    )
    smoke_parser = add(
        "prod-smoke",
        prod_smoke,
        "Build and start compose.prod.yaml with throwaway values, check it, "
        "round-trip a backup and remove everything.",
    )
    smoke_parser.add_argument(
        "--no-build", action="store_true", help="reuse the images tagged smoke"
    )
    smoke_parser.add_argument(
        "--browser",
        action="store_true",
        help="also render the app in headless Chromium and check for CSP violations",
    )
    smoke_parser.add_argument(
        "--keep", action="store_true", help="leave the stack and its temp files"
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        args.handler(args, build_env())
    except TaskError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
