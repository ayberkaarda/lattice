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
import os
import shutil
import subprocess
import sys
from collections.abc import Callable, Sequence
from pathlib import Path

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


def run(command: Sequence[str], env: dict[str, str], cwd: Path = ROOT) -> None:
    # Resolve through PATH explicitly so that npm.cmd is found on Windows.
    executable = shutil.which(command[0], path=env.get("PATH"))
    if executable is None:
        raise TaskError(f"command not found: {command[0]}")
    printable = " ".join(command)
    location = "" if cwd == ROOT else f" (in {cwd.relative_to(ROOT).as_posix()})"
    print(f"$ {printable}{location}", flush=True)
    code = subprocess.run(
        [executable, *command[1:]], cwd=cwd, env=env, check=False
    ).returncode
    if code != 0:
        raise TaskError(f"exit code {code}: {printable}{location}")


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
    try:
        run((*compose, "up", "--detach", "--wait", "--build"), env)
        run_all(
            [
                lambda: run(
                    (sys.executable, "deploy/nginx/check_edge.py", "--base", base)
                    + ("--mailpit", mailpit),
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
