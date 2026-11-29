"""Headless benchmark of the map snapshot and the realtime operation path.

Measures three performance budgets against a real server process (uvicorn
serving ``config.asgi``, PostgreSQL and Redis) over HTTP and WebSocket:

* ``GET /api/v1/maps/{id}/snapshot/`` of a map with 2 000 nodes,
  200 sequential requests after a warm-up (budget p95 < 150 ms);
* ``op.submit`` -> ``op.ack`` over WebSocket, 1 000 operations
  (budget p95 < 80 ms server-side);
* ``op.broadcast`` latency to a second WebSocket client (budget p95 < 200 ms).

Usage (from ``backend/``)::

    uv run python scripts/bench_operations.py --json bench.json

Without ``--base-url`` the script starts its own throwaway PostgreSQL and
Redis containers (docker) on free loopback ports, migrates, and serves the
application with uvicorn through :mod:`scripts.bench_asgi` (a measurement-only
wrapper that records server-side timings); everything is removed at the end.
With ``--base-url`` it measures an already running server; the benchmark
data is then created through the ORM with the ``LATTICE_*`` environment of
this process, which must point at that server's database.

Operations are paced below the realtime rate limit (default 15 ops/s with at
most one operation in flight; the limit is 20/s, burst 50, per user and
connection), so no measurement includes rate-limit rejections; any rejection
fails the run. The output states the pacing and every server setting override.

Percentiles use the nearest-rank method on the measured samples.
Exit status: 0 measured, 1 error, 3 budget missed with ``--enforce-budgets``.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import math
import os
import platform
import random
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import uuid
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from http.client import HTTPConnection, HTTPException, HTTPSConnection
from pathlib import Path
from typing import TYPE_CHECKING, Any, Final, TextIO
from urllib.parse import urlsplit

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator, Mapping, Sequence

    from websockets.asyncio.client import ClientConnection

BACKEND_DIR: Final = Path(__file__).resolve().parents[1]

# Budgets in milliseconds (p95).
SNAPSHOT_BUDGET_MS: Final = 150.0
ACK_BUDGET_MS: Final = 80.0
BROADCAST_BUDGET_MS: Final = 200.0

# Server-side rate limit defaults (common.ratelimit); the pacing stays below them.
SERVER_OPS_PER_SECOND: Final = 20.0
SERVER_OPS_BURST: Final = 50

POSTGRES_IMAGE: Final = "postgres:19.0"
REDIS_IMAGE: Final = "redis:8.12.0"
DEFAULT_ORIGIN: Final = "http://localhost:4200"
SETTINGS_MODULE: Final = "config.settings.dev"
STARTUP_TIMEOUT_SECONDS: Final = 90.0
REPLY_TIMEOUT_SECONDS: Final = 10.0
KEEPALIVE_SECONDS: Final = 20.0
HTTP_OK: Final = 200
HTTP_CREATED: Final = 201

EXIT_OK: Final = 0
EXIT_ERROR: Final = 1
EXIT_BUDGET: Final = 3

# Children of the root and of every other node in the generated tree.
ROOT_FANOUT: Final = 10
FANOUT: Final = 8


class BenchError(Exception):
    """The benchmark could not run or produced invalid results."""


# ---------------------------------------------------------------- measurement helpers


def percentile(values: Sequence[float], pct: float) -> float:
    """Return the nearest-rank percentile ``pct`` (0 < pct <= 100) of ``values``."""
    if not values:
        msg = "percentile of an empty sample"
        raise ValueError(msg)
    if not 0 < pct <= 100:  # noqa: PLR2004 - percent bounds
        msg = "pct must be in (0, 100]"
        raise ValueError(msg)
    ordered = sorted(values)
    rank = math.ceil(pct / 100 * len(ordered))
    return ordered[max(rank, 1) - 1]


@dataclass(frozen=True, slots=True)
class Row:
    """One line of the result table."""

    metric: str
    n: int
    p50: float
    p95: float
    p99: float
    max: float
    budget_ms: float | None
    passed: bool | None
    method: str

    @property
    def budget(self) -> str:
        """Budget as printed in the table."""
        return "-" if self.budget_ms is None else f"p95 < {self.budget_ms:g} ms"

    @property
    def verdict(self) -> str:
        """Pass/fail as printed in the table."""
        if self.passed is None:
            return "info"
        return "pass" if self.passed else "FAIL"


def summarize(metric: str, values: Sequence[float], budget_ms: float | None, method: str) -> Row:
    """Summarize samples in milliseconds against an optional p95 budget."""
    p95 = percentile(values, 95)
    return Row(
        metric=metric,
        n=len(values),
        p50=percentile(values, 50),
        p95=p95,
        p99=percentile(values, 99),
        max=max(values),
        budget_ms=budget_ms,
        passed=None if budget_ms is None else p95 < budget_ms,
        method=method,
    )


TABLE_HEADER: Final = ("metric", "n", "p50 ms", "p95 ms", "p99 ms", "max ms", "budget", "result")


def _cells(rows: Sequence[Row]) -> list[tuple[str, ...]]:
    return [
        (
            row.metric,
            str(row.n),
            f"{row.p50:.2f}",
            f"{row.p95:.2f}",
            f"{row.p99:.2f}",
            f"{row.max:.2f}",
            row.budget,
            row.verdict,
        )
        for row in rows
    ]


def format_table(rows: Sequence[Row]) -> str:
    """Render rows as a fixed-width text table (milliseconds)."""
    header = TABLE_HEADER
    cells = _cells(rows)
    widths = [max(len(line[i]) for line in [header, *cells]) for i in range(len(header))]

    def render(line: Sequence[str]) -> str:
        first = line[0].ljust(widths[0])
        rest = [value.rjust(width) for value, width in zip(line[1:], widths[1:], strict=True)]
        return "  ".join([first, *rest])

    rule = "  ".join("-" * width for width in widths)
    return "\n".join([render(header), rule, *(render(line) for line in cells)])


def format_markdown(
    rows: Sequence[Row], *, machine: dict[str, Any], target: str, workload: dict[str, Any]
) -> str:
    """Render rows as a Markdown section (e.g. for a CI job summary) with runner and samples."""

    def cell(text: str) -> str:
        return text.replace("|", r"\|")

    def line(values: Sequence[str]) -> str:
        return "| " + " | ".join(values) + " |"

    def verdict(text: str) -> str:
        return "**FAIL**" if text == "FAIL" else text

    body = [
        line([cell(value) for value in values[:-1]] + [verdict(values[-1])])
        for values in _cells(rows)
    ]
    runner = (
        f"Runner: {machine.get('cpu')}, {machine.get('logical_cpus')} logical CPUs,"
        f" {machine.get('os')}, Python {machine.get('python')}. Target: {target}."
    )
    samples = (
        f"Workload: {workload.get('nodes')} nodes; {workload.get('snapshot_requests')}"
        f" snapshot requests and {workload.get('ops')} WebSocket operations measured"
        " after warm-up; nearest-rank percentiles."
    )
    return "\n".join(
        [
            "### Server performance budgets (bench_operations.py)",
            "",
            line(TABLE_HEADER),
            line(["---", *("---:" for _ in TABLE_HEADER[1:-2]), "---", "---"]),
            *body,
            "",
            runner,
            "",
            samples,
            "",
        ]
    )


def parse_server_env(items: Sequence[str]) -> dict[str, str]:
    """Parse repeated ``KEY=VALUE`` options."""
    result: dict[str, str] = {}
    for item in items:
        key, sep, value = item.partition("=")
        if not sep or not key or not key.replace("_", "").isalnum():
            msg = f"--server-env expects KEY=VALUE, got {item!r}"
            raise argparse.ArgumentTypeError(msg)
        result[key] = value
    return result


def _positive_int(text: str) -> int:
    value = int(text)
    if value <= 0:
        msg = "must be a positive integer"
        raise argparse.ArgumentTypeError(msg)
    return value


def _non_negative_int(text: str) -> int:
    value = int(text)
    if value < 0:
        msg = "must not be negative"
        raise argparse.ArgumentTypeError(msg)
    return value


def _positive_float(text: str) -> float:
    value = float(text)
    if not value > 0 or math.isinf(value):
        msg = "must be a positive number"
        raise argparse.ArgumentTypeError(msg)
    return value


def build_parser() -> argparse.ArgumentParser:
    """Return the command-line parser."""
    parser = argparse.ArgumentParser(
        prog="bench_operations.py",
        description="Benchmark the snapshot endpoint and the realtime operation path.",
    )
    target = parser.add_argument_group("target")
    target.add_argument(
        "--base-url",
        help="Measure a running server (http[s]://host:port); default: start a local stack.",
    )
    target.add_argument("--origin", help="Origin header of the WebSocket clients.")
    target.add_argument(
        "--insecure", action="store_true", help="Skip TLS verification (self-signed edge)."
    )
    target.add_argument(
        "--timings-token",
        help="With --base-url: token of a server run through scripts.bench_asgi.",
    )
    target.add_argument(
        "--server-env",
        action="append",
        default=[],
        metavar="KEY=VALUE",
        help="Extra environment of the local server (repeatable); reported in the output.",
    )
    target.add_argument("--postgres-image", default=POSTGRES_IMAGE)
    target.add_argument("--redis-image", default=REDIS_IMAGE)
    target.add_argument("--log-dir", type=Path, help="Directory for server and docker logs.")

    load = parser.add_argument_group("workload")
    load.add_argument("--nodes", type=_positive_int, default=2_000)
    load.add_argument("--links", type=_non_negative_int, default=100)
    load.add_argument("--snapshot-requests", type=_positive_int, default=200)
    load.add_argument("--snapshot-warmup", type=_non_negative_int, default=20)
    load.add_argument("--ops", type=_positive_int, default=1_000)
    load.add_argument("--op-warmup", type=_non_negative_int, default=20)
    load.add_argument(
        "--op-rate",
        type=_positive_float,
        default=15.0,
        help="Operations per second, one in flight (default 15, below the 20/s limit).",
    )
    load.add_argument("--seed", type=int, default=1, help="Seed of the operation mix.")

    output = parser.add_argument_group("output")
    output.add_argument("--json", type=Path, help="Write the results as JSON to this path.")
    output.add_argument(
        "--markdown",
        type=Path,
        help="Append the results as a Markdown table to this path (e.g. a CI job summary).",
    )
    output.add_argument(
        "--enforce-budgets", action="store_true", help="Exit with status 3 when a budget is missed."
    )
    return parser


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """Parse and cross-check the command line."""
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        args.server_env = parse_server_env(args.server_env)
    except argparse.ArgumentTypeError as error:
        parser.error(str(error))
    if args.base_url is not None:
        parts = urlsplit(args.base_url)
        if parts.scheme not in {"http", "https"} or not parts.hostname or parts.path.strip("/"):
            parser.error("--base-url must look like http[s]://host[:port]")
        if args.server_env:
            parser.error("--server-env only applies to the local stack")
    elif args.timings_token is not None:
        parser.error("--timings-token only applies with --base-url")
    if args.nodes < 2:  # noqa: PLR2004 - a root and one more node
        parser.error("--nodes must be at least 2")
    return args


def machine_description() -> dict[str, Any]:
    """Describe the host without user or host names."""
    cpu = platform.processor() or platform.machine()
    cpuinfo = Path("/proc/cpuinfo")
    if cpuinfo.is_file():
        for line in cpuinfo.read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith("model name"):
                cpu = line.partition(":")[2].strip()
                break
    return {
        "cpu": cpu,
        "logical_cpus": os.cpu_count(),
        "os": f"{platform.system()} {platform.release()} ({platform.machine()})",
        "python": platform.python_version(),
    }


def _out(text: str = "", stream: TextIO | None = None) -> None:
    (stream or sys.stdout).write(text + "\n")
    (stream or sys.stdout).flush()


# ---------------------------------------------------------------- local stack


# Host ports of the compose.test.yaml stack (variable -> default). The local stack never
# takes one of them, so a test stack started during or after a run cannot collide with it.
TEST_STACK_PORTS: Final = {
    "LATTICE_TEST_DB_PORT": 55432,
    "LATTICE_TEST_REDIS_PORT": 56379,
    "LATTICE_TEST_BACKEND_PORT": 58000,
    "LATTICE_TEST_MAILPIT_UI_PORT": 58025,
    "LATTICE_TEST_MAILPIT_SMTP_PORT": 51025,
    "LATTICE_TEST_EDGE_PORT": 58443,
}


def reserved_ports(environ: Mapping[str, str]) -> set[int]:
    """Return the test-stack host ports, honouring the ``LATTICE_TEST_*_PORT`` overrides."""
    ports: set[int] = set()
    for variable, default in TEST_STACK_PORTS.items():
        value = environ.get(variable, "")
        ports.add(int(value) if value.isdigit() else default)
    return ports


def free_port(reserved: set[int]) -> int:
    """Return a free loopback port outside ``reserved``.

    Probes that landed on a reserved port stay bound until a usable one is found, so the
    operating system cannot hand out the same reserved port again.
    """
    held: list[socket.socket] = []
    try:
        for _ in range(100):
            probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            held.append(probe)
            probe.bind(("127.0.0.1", 0))
            port = int(probe.getsockname()[1])
            if port not in reserved:
                return port
    finally:
        for probe in held:
            probe.close()
    msg = "no free loopback port outside the test stack's ports"
    raise BenchError(msg)


_NO_WINDOW: Final = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def _run(command: Sequence[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:  # noqa: ANN401
    return subprocess.run(  # noqa: S603 - fixed argument lists, no shell
        list(command),
        check=False,
        capture_output=True,
        text=True,
        creationflags=_NO_WINDOW,
        **kwargs,
    )


def _wait_for(
    probe: Callable[[], bool], what: str, timeout: float = STARTUP_TIMEOUT_SECONDS
) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if probe():
            return
        time.sleep(0.5)
    msg = f"{what} did not become ready within {timeout:g} s"
    raise BenchError(msg)


@dataclass
class LocalStack:
    """Throwaway PostgreSQL + Redis containers and a uvicorn server on free ports."""

    log_dir: Path
    server_env: dict[str, str]
    postgres_image: str
    redis_image: str
    tag: str = field(default_factory=lambda: secrets.token_hex(4))
    containers: list[str] = field(default_factory=list)
    server: subprocess.Popen[bytes] | None = None
    env: dict[str, str] = field(default_factory=dict)
    base_url: str = ""
    timings_token: str = field(default_factory=lambda: secrets.token_urlsafe(24))

    def start(self) -> None:
        """Start the containers, migrate and serve the application."""
        docker = shutil.which("docker")
        if docker is None:
            msg = "docker is required for the local stack (or pass --base-url)"
            raise BenchError(msg)
        reserved = reserved_ports(os.environ)
        db_port = free_port(reserved)
        redis_port = free_port(reserved | {db_port})
        http_port = free_port(reserved | {db_port, redis_port})
        password = secrets.token_urlsafe(18)
        self._container(
            docker,
            f"lattice-bench-pg-{self.tag}",
            ["-e", "POSTGRES_DB=lattice", "-e", "POSTGRES_USER=lattice"],
            ["-e", f"POSTGRES_PASSWORD={password}", "--tmpfs", "/var/lib/postgresql"],
            ["-p", f"127.0.0.1:{db_port}:5432", self.postgres_image],
        )
        self._container(
            docker,
            f"lattice-bench-redis-{self.tag}",
            ["-p", f"127.0.0.1:{redis_port}:6379", self.redis_image],
            ["redis-server", "--save", "", "--appendonly", "no"],
        )
        database_url = f"postgresql://lattice:{password}@127.0.0.1:{db_port}/lattice"
        redis_url = f"redis://127.0.0.1:{redis_port}/0"
        _wait_for(lambda: _postgres_ready(database_url), "PostgreSQL")
        _wait_for(lambda: _redis_ready(redis_url), "Redis")
        self.env = server_environment(database_url, redis_url, self.server_env)
        migrate = _run(
            [sys.executable, "manage.py", "migrate", "--noinput"], cwd=BACKEND_DIR, env=self.env
        )
        (self.log_dir / "migrate.log").write_text(migrate.stdout + migrate.stderr, "utf-8")
        if migrate.returncode != 0:
            msg = f"migrate failed (see {self.log_dir / 'migrate.log'})"
            raise BenchError(msg)
        self.base_url = f"http://127.0.0.1:{http_port}"
        server_log = (self.log_dir / "uvicorn.log").open("wb")
        self.server = subprocess.Popen(  # noqa: S603 - fixed argument list, no shell
            [
                sys.executable,
                "-m",
                "uvicorn",
                "--factory",
                "scripts.bench_asgi:create_application",
                "--host",
                "127.0.0.1",
                "--port",
                str(http_port),
                # The same flags as the image CMD (backend/Dockerfile).
                "--lifespan",
                "off",
                "--no-server-header",
                "--ws-max-size",
                "65536",
            ],
            cwd=BACKEND_DIR,
            env={**self.env, "BENCH_TIMINGS_TOKEN": self.timings_token},
            stdout=server_log,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            creationflags=_NO_WINDOW,
        )
        server_log.close()
        _wait_for(self._server_ready, "uvicorn")

    def _container(self, docker: str, name: str, *parts: Sequence[str]) -> None:
        arguments = [docker, "run", "-d", "--rm", "--name", name]
        for part in parts:
            arguments.extend(part)
        # The image and command come last in the parts above.
        result = _run(arguments)
        if result.returncode != 0:
            msg = f"docker run {name} failed: {result.stderr.strip()}"
            raise BenchError(msg)
        self.containers.append(name)

    def _server_ready(self) -> bool:
        if self.server is not None and self.server.poll() is not None:
            msg = f"uvicorn exited with {self.server.returncode} (see {self.log_dir}/uvicorn.log)"
            raise BenchError(msg)
        try:
            status, _ = HttpClient(self.base_url).request("GET", "/readyz")
        except OSError, HTTPException:
            return False
        return status == HTTP_OK

    def stop(self) -> None:
        """Stop the server and remove the containers (also after a failed start)."""
        if self.server is not None and self.server.poll() is None:
            self.server.terminate()
            try:
                self.server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.server.kill()
                self.server.wait(timeout=10)
        docker = shutil.which("docker")
        if docker is not None:
            for name in self.containers:
                _run([docker, "rm", "-f", name])
        self.containers.clear()


def server_environment(
    database_url: str, redis_url: str, overrides: dict[str, str]
) -> dict[str, str]:
    """Environment of the benchmark server and of the in-process seeding.

    Inherited ``LATTICE_*`` variables are dropped so the caller's shell cannot
    point the benchmark elsewhere; the rate limit is set to its defaults
    explicitly so a local ``.env`` cannot change it unnoticed.
    """
    env = {key: value for key, value in os.environ.items() if not key.startswith("LATTICE_")}
    env.pop("VIRTUAL_ENV", None)
    env.update(
        {
            "DJANGO_SETTINGS_MODULE": SETTINGS_MODULE,
            "LATTICE_SECRET_KEY": "bench-only-" + secrets.token_urlsafe(48),
            "LATTICE_DEBUG": "false",
            "LATTICE_ALLOWED_HOSTS": "127.0.0.1,localhost",
            "LATTICE_ALLOWED_ORIGINS": DEFAULT_ORIGIN,
            "LATTICE_DATABASE_URL": database_url,
            "LATTICE_REDIS_URL": redis_url,
            # The same level as the compose stacks: one JSON line per request.
            "LATTICE_LOG_LEVEL": "INFO",
            "LATTICE_RATE_LIMIT_OPERATIONS_PER_SECOND": f"{SERVER_OPS_PER_SECOND:g}",
            "LATTICE_RATE_LIMIT_OPERATIONS_BURST": str(SERVER_OPS_BURST),
            "LATTICE_MAX_SOCKETS_PER_USER": "10",
        }
    )
    env.update(overrides)
    return env


def _postgres_ready(url: str) -> bool:
    import psycopg  # noqa: PLC0415 - only needed for the local stack

    try:
        with psycopg.connect(url, connect_timeout=2) as connection:
            connection.execute("SELECT 1")
    except psycopg.Error:
        return False
    return True


def _redis_ready(url: str) -> bool:
    import redis  # noqa: PLC0415 - only needed for the local stack

    try:
        return bool(redis.Redis.from_url(url, socket_connect_timeout=2).ping())
    except redis.RedisError:
        return False


# ---------------------------------------------------------------- data


@dataclass(frozen=True, slots=True)
class BenchData:
    """Accounts and the map created for one run."""

    tag: str
    password: str
    editor_email: str
    viewer_email: str
    map_id: str
    nodes: int
    links: int


def build_content(nodes: int, links: int, rng: random.Random) -> dict[str, list[dict[str, Any]]]:
    """Return a breadth-first tree of ``nodes`` nodes and ``links`` cross-links.

    The root has ``ROOT_FANOUT`` children and every other node up to
    ``FANOUT``; sibling keys come from :func:`apps.maps.ordering.spread`.
    """
    from apps.maps import ordering  # noqa: PLC0415 - Django app code, imported after setup

    ids = [uuid.uuid4() for _ in range(nodes)]
    parents: list[uuid.UUID | None] = [None]
    children: dict[int, list[int]] = {}
    next_parent, filled = 0, 0
    for index in range(1, nodes):
        limit = ROOT_FANOUT if next_parent == 0 else FANOUT
        children.setdefault(next_parent, []).append(index)
        parents.append(ids[next_parent])
        filled += 1
        if filled == limit:
            next_parent, filled = next_parent + 1, 0
    positions = {0: ordering.FIRST_KEY}
    for kids in children.values():
        positions.update(zip(kids, ordering.spread(len(kids)), strict=True))
    palette = ("#3b82f6", "#16a34a", "#dc2626", "#9333ea")
    node_rows = [
        {
            "id": ids[index],
            "parent_id": parents[index],
            "position": positions[index],
            "text": f"Benchmark node {index}",
            "style": {"color": palette[index % len(palette)]} if index % 10 == 0 else {},
        }
        for index in range(nodes)
    ]
    pairs: set[tuple[int, int]] = set()
    while len(pairs) < min(links, (nodes - 1) * (nodes - 2)):
        source, target = rng.randrange(1, nodes), rng.randrange(1, nodes)
        if source != target:
            pairs.add((source, target))
    link_rows = [
        {"source_id": ids[source], "target_id": ids[target], "label": None}
        for source, target in sorted(pairs)
    ]
    return {"nodes": node_rows, "links": link_rows}


def seed(nodes: int, links: int, rng: random.Random) -> BenchData:
    """Create an editor, a viewer, a workspace and the map through the ORM."""
    if str(BACKEND_DIR) not in sys.path:
        sys.path.insert(0, str(BACKEND_DIR))
    os.environ.setdefault("DJANGO_SETTINGS_MODULE", SETTINGS_MODULE)
    import django  # noqa: PLC0415 - set up only once the environment is final

    django.setup()
    from django.db import connections, transaction  # noqa: PLC0415

    from apps.accounts.models import User  # noqa: PLC0415
    from apps.maps import services  # noqa: PLC0415
    from apps.workspaces.models import Membership, Role, Workspace  # noqa: PLC0415

    tag = secrets.token_hex(4)
    password = secrets.token_urlsafe(24)
    editor_email = f"bench-editor-{tag}@example.com"
    viewer_email = f"bench-viewer-{tag}@example.com"
    content = build_content(nodes, links, rng)
    try:
        with transaction.atomic():
            editor = User.objects.create_user(
                editor_email, password, display_name="Bench Editor", is_email_verified=True
            )
            viewer = User.objects.create_user(
                viewer_email, password, display_name="Bench Viewer", is_email_verified=True
            )
            workspace = Workspace.objects.create(
                slug=f"bench-{tag}", name=f"Benchmark {tag}", created_by=editor
            )
            Membership.objects.create(workspace=workspace, user=editor, role=Role.OWNER)
            Membership.objects.create(workspace=workspace, user=viewer, role=Role.VIEWER)
        created = services.create_map_from_content(
            workspace_id=workspace.pk,
            actor=editor,
            title=f"Benchmark map ({nodes} nodes)",
            content=services.MapContent(
                settings={}, nodes=content["nodes"], links=content["links"]
            ),
        )
    finally:
        connections.close_all()
    return BenchData(
        tag=tag,
        password=password,
        editor_email=editor_email,
        viewer_email=viewer_email,
        map_id=str(created.pk),
        nodes=nodes,
        links=len(content["links"]),
    )


# ---------------------------------------------------------------- HTTP


class HttpClient:
    """A keep-alive HTTP/1.1 client over :mod:`http.client` (one connection)."""

    def __init__(self, base_url: str, *, insecure: bool = False, timeout: float = 30.0) -> None:
        parts = urlsplit(base_url)
        host = parts.hostname or "127.0.0.1"
        if parts.scheme == "https":
            context = ssl.create_default_context()
            if insecure:
                context.check_hostname = False
                context.verify_mode = ssl.CERT_NONE
            self.connection: HTTPConnection = HTTPSConnection(
                host, parts.port, timeout=timeout, context=context
            )
        else:
            self.connection = HTTPConnection(host, parts.port, timeout=timeout)

    def request(
        self,
        method: str,
        path: str,
        *,
        body: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, bytes]:
        """Send one request and read the whole response."""
        sent_headers = {"Accept": "application/json", **(headers or {})}
        payload = None
        if body is not None:
            payload = json.dumps(body).encode()
            sent_headers["Content-Type"] = "application/json"
        for attempt in range(2):
            try:
                self.connection.request(method, path, body=payload, headers=sent_headers)
                response = self.connection.getresponse()
                return response.status, response.read()
            except ConnectionError, HTTPException:
                self.connection.close()
                if attempt:
                    raise
        raise AssertionError  # pragma: no cover - the loop returns or raises

    def close(self) -> None:
        """Close the connection."""
        self.connection.close()


def _json(status: int, body: bytes, expected: int, what: str) -> dict[str, Any]:
    if status != expected:
        msg = f"{what}: HTTP {status}: {body[:300].decode(errors='replace')}"
        raise BenchError(msg)
    document = json.loads(body)
    if not isinstance(document, dict):
        msg = f"{what}: unexpected response"
        raise BenchError(msg)
    return document


def log_in(client: HttpClient, email: str, password: str) -> str:
    """Return an access token."""
    status, body = client.request(
        "POST", "/api/v1/auth/login/", body={"email": email, "password": password}
    )
    return str(_json(status, body, HTTP_OK, "login")["access"])


def issue_ticket(client: HttpClient, token: str, map_id: str) -> str:
    """Return a one-time realtime ticket for ``map_id``."""
    status, body = client.request(
        "POST",
        "/api/v1/realtime/tickets/",
        body={"map_id": map_id},
        headers={"Authorization": f"Bearer {token}"},
    )
    return str(_json(status, body, HTTP_CREATED, "ticket")["ticket"])


@dataclass
class SnapshotResult:
    """Client-observed durations (ms) and the request ids sent."""

    client_ms: list[float]
    request_ids: list[str]
    document: dict[str, Any]


def bench_snapshot(
    client: HttpClient, token: str, data: BenchData, *, warmup: int, requests: int
) -> SnapshotResult:
    """Fetch the snapshot ``warmup`` times unmeasured, then ``requests`` times measured."""
    path = f"/api/v1/maps/{data.map_id}/snapshot/"
    run = secrets.token_hex(4)
    durations: list[float] = []
    request_ids: list[str] = []
    document: dict[str, Any] = {}
    for index in range(warmup + requests):
        request_id = f"bench-snapshot-{run}-{index}"
        headers = {"Authorization": f"Bearer {token}", "X-Request-ID": request_id}
        started = time.perf_counter()
        status, body = client.request("GET", path, headers=headers)
        elapsed = (time.perf_counter() - started) * 1000
        if status != HTTP_OK:
            msg = f"snapshot: HTTP {status}"
            raise BenchError(msg)
        if index == 0:
            document = json.loads(body)
            if len(document["nodes"]) != data.nodes:
                msg = f"snapshot returned {len(document['nodes'])} nodes, expected {data.nodes}"
                raise BenchError(msg)
        if index >= warmup:
            durations.append(elapsed)
            request_ids.append(request_id)
    return SnapshotResult(durations, request_ids, document)


def fetch_server_timings(client: HttpClient, token: str) -> dict[str, Any]:
    """Read (and clear) the timings recorded by :mod:`scripts.bench_asgi`."""
    from scripts.bench_asgi import TIMINGS_PATH  # noqa: PLC0415 - light module, no Django

    status, body = client.request("GET", TIMINGS_PATH, headers={"X-Bench-Token": token})
    return _json(status, body, HTTP_OK, "server timings")


# ---------------------------------------------------------------- WebSocket


class OperationMix:
    """Deterministic mix of node.create, node.update_text and node.update_style.

    Node versions are tracked from every acknowledged canonical operation
    (including rebalanced siblings), so text updates carry the right
    ``prev_version`` and never conflict.
    """

    def __init__(self, snapshot: dict[str, Any], rng: random.Random) -> None:
        self.rng = rng
        self.versions: dict[str, int] = {node["id"]: node["version"] for node in snapshot["nodes"]}
        self.parents = [node["id"] for node in snapshot["nodes"]]
        self.client_id = str(uuid.uuid4())

    def submission(self, client_seq: int) -> dict[str, Any]:
        """Return the ``op.submit`` frame number ``client_seq``."""
        roll = self.rng.random()
        identity = {"type": "op.submit", "client_id": self.client_id, "client_seq": client_seq}
        if roll < 0.3:  # noqa: PLR2004 - share of creates
            payload = {
                "node_id": str(uuid.uuid7()),
                "parent_id": self.rng.choice(self.parents),
                "after_id": None,
                "text": f"Benchmark op {client_seq}",
                "style": {},
            }
            return {**identity, "kind": "node.create", "payload": payload}
        node_id = self.rng.choice(list(self.versions))
        if roll < 0.7:  # noqa: PLR2004 - share of text updates
            payload = {
                "node_id": node_id,
                "text": f"Edited by op {client_seq}",
                "prev_version": self.versions[node_id],
            }
            return {**identity, "kind": "node.update_text", "payload": payload}
        color = f"#{self.rng.randrange(0x1000000):06x}"
        payload = {"node_id": node_id, "style_patch": {"color": color}}
        return {**identity, "kind": "node.update_style", "payload": payload}

    def acknowledge(self, operation: dict[str, Any]) -> None:
        """Record the node versions written by a canonical operation."""
        result = operation.get("result") or {}
        if operation["kind"] == "node.create":
            node = result["node"]
            self.versions[node["id"]] = node["version"]
        elif "version" in result:
            self.versions[operation["payload"]["node_id"]] = result["version"]
        for placement in result.get("rebalanced", ()):
            self.versions[placement["node_id"]] = placement["version"]


@dataclass
class SocketResult:
    """Client-side samples of the WebSocket phase (ms) and the measured identities."""

    ack_client_ms: list[float] = field(default_factory=list)
    broadcast_client_ms: list[float] = field(default_factory=list)
    measured_keys: list[str] = field(default_factory=list)
    measured_seqs: list[int] = field(default_factory=list)
    kinds: dict[str, int] = field(default_factory=dict)
    rejects: list[dict[str, Any]] = field(default_factory=list)
    elapsed_seconds: float = 0.0


def websocket_url(base_url: str, map_id: str, ticket: str) -> str:
    """Return the socket URL for ``map_id`` on the server at ``base_url``."""
    parts = urlsplit(base_url)
    scheme = "wss" if parts.scheme == "https" else "ws"
    return f"{scheme}://{parts.netloc}/ws/maps/{map_id}/?ticket={ticket}"


class _Socket:
    """One client: a reader task routing frames and an application-level keepalive."""

    def __init__(self, name: str, connection: ClientConnection) -> None:
        self.name = name
        self.connection = connection
        self.replies: dict[int, asyncio.Future[tuple[dict[str, Any], float]]] = {}
        self.broadcasts: dict[str, float] = {}
        self.broadcast_seqs: list[int] = []
        self.last_sent = time.monotonic()
        self.failure: BaseException | None = None

    async def hello(self) -> dict[str, Any]:
        frame = json.loads(await asyncio.wait_for(self.connection.recv(), REPLY_TIMEOUT_SECONDS))
        if frame.get("type") != "hello":
            msg = f"{self.name}: expected hello, got {frame.get('type')!r}"
            raise BenchError(msg)
        return dict(frame)

    async def send(self, frame: dict[str, Any]) -> None:
        self.last_sent = time.monotonic()
        await self.connection.send(json.dumps(frame))

    async def read(self) -> None:
        try:
            async for raw in self.connection:
                received = time.perf_counter()
                frame = json.loads(raw)
                kind = frame.get("type")
                if kind in {"op.ack", "op.reject"}:
                    future = self.replies.pop(frame.get("client_seq"), None)
                    if future is not None and not future.done():
                        future.set_result((frame, received))
                elif kind == "op.broadcast":
                    self.broadcasts[f"{frame.get('client_id')}:{frame.get('client_seq')}"] = (
                        received
                    )
                    self.broadcast_seqs.append(int(frame["seq"]))
                elif kind == "error":
                    self.failure = BenchError(f"{self.name}: server error frame {frame}")
                    break
        except Exception as error:  # noqa: BLE001 - surfaced to the benchmark loop
            self.failure = error
        if self.failure is None:
            self.failure = BenchError(f"{self.name}: socket closed {self.connection.close_code}")
        for future in self.replies.values():
            if not future.done():
                future.set_exception(self.failure)

    async def keepalive(self) -> None:
        while True:
            await asyncio.sleep(1)
            if time.monotonic() - self.last_sent >= KEEPALIVE_SECONDS:
                await self.send({"type": "ping"})


async def bench_websocket(
    args: argparse.Namespace,
    base_url: str,
    data: BenchData,
    tickets: Callable[[], tuple[str, str]],
    snapshot: dict[str, Any],
) -> SocketResult:
    """Submit operations on socket A and watch their broadcasts on socket B."""
    from websockets.asyncio.client import connect  # noqa: PLC0415 - optional at import
    from websockets.typing import Origin  # noqa: PLC0415

    origin = Origin(args.origin or DEFAULT_ORIGIN)
    context: ssl.SSLContext | None = None
    if urlsplit(base_url).scheme == "https":
        context = ssl.create_default_context()
        if args.insecure:
            context.check_hostname = False
            context.verify_mode = ssl.CERT_NONE
    editor_ticket, viewer_ticket = await asyncio.to_thread(tickets)
    options: dict[str, Any] = {"origin": origin, "proxy": None, "open_timeout": 10}
    if context is not None:
        options["ssl"] = context
    result = SocketResult()
    async with (
        connect(websocket_url(base_url, data.map_id, editor_ticket), **options) as editor_ws,
        connect(websocket_url(base_url, data.map_id, viewer_ticket), **options) as viewer_ws,
    ):
        editor, viewer = _Socket("editor", editor_ws), _Socket("viewer", viewer_ws)
        hello_editor, hello_viewer = await editor.hello(), await viewer.hello()
        if hello_editor.get("role") != "owner" or hello_viewer.get("role") != "viewer":
            msg = f"unexpected roles {hello_editor.get('role')}/{hello_viewer.get('role')}"
            raise BenchError(msg)
        tasks = [
            asyncio.create_task(task)
            for task in (editor.read(), viewer.read(), editor.keepalive(), viewer.keepalive())
        ]
        try:
            mix = OperationMix(snapshot, random.Random(args.seed))  # noqa: S311 - workload
            await _submit_all(args, editor, viewer, mix, result)
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        seqs = viewer.broadcast_seqs
        if seqs != sorted(seqs) or len(set(seqs)) != len(seqs):
            # Not an error for clients (they reorder by seq), but worth reporting.
            _out(f"note: viewer saw broadcasts out of seq order ({len(seqs)} frames)", sys.stderr)
    return result


async def _submit_all(
    args: argparse.Namespace,
    editor: _Socket,
    viewer: _Socket,
    mix: OperationMix,
    result: SocketResult,
) -> None:
    loop = asyncio.get_running_loop()
    interval = 1 / args.op_rate
    total = args.op_warmup + args.ops
    sent_at: dict[str, float] = {}
    started = time.perf_counter()
    next_at = started
    for client_seq in range(1, total + 1):
        delay = next_at - time.perf_counter()
        if delay > 0:
            await asyncio.sleep(delay)
        frame = mix.submission(client_seq)
        future: asyncio.Future[tuple[dict[str, Any], float]] = loop.create_future()
        editor.replies[client_seq] = future
        sent = time.perf_counter()
        next_at = sent + interval
        await editor.send(frame)
        reply, received = await asyncio.wait_for(future, REPLY_TIMEOUT_SECONDS)
        if reply["type"] == "op.reject":
            result.rejects.append(reply)
            continue
        mix.acknowledge(reply["op"])
        if client_seq > args.op_warmup:
            key = f"{mix.client_id}:{client_seq}"
            result.ack_client_ms.append((received - sent) * 1000)
            result.measured_keys.append(key)
            result.measured_seqs.append(int(reply["seq"]))
            result.kinds[frame["kind"]] = result.kinds.get(frame["kind"], 0) + 1
            sent_at[key] = sent
    result.elapsed_seconds = time.perf_counter() - started
    deadline = time.monotonic() + REPLY_TIMEOUT_SECONDS
    while any(key not in viewer.broadcasts for key in sent_at) and time.monotonic() < deadline:
        if viewer.failure is not None:
            raise viewer.failure
        await asyncio.sleep(0.05)
    missing = [key for key in sent_at if key not in viewer.broadcasts]
    if missing:
        msg = f"viewer did not receive {len(missing)} broadcasts"
        raise BenchError(msg)
    result.broadcast_client_ms = [
        (viewer.broadcasts[key] - sent_at[key]) * 1000 for key in result.measured_keys
    ]


# ---------------------------------------------------------------- run


@contextlib.contextmanager
def _target(
    args: argparse.Namespace, log_dir: Path
) -> Iterator[tuple[str, str | None, dict[str, str]]]:
    """Yield (base URL, timings token, server overrides) and clean up afterwards."""
    if args.base_url is not None:
        yield args.base_url.rstrip("/"), args.timings_token, {}
        return
    stack = LocalStack(log_dir, args.server_env, args.postgres_image, args.redis_image)
    try:
        _out(f"starting local stack (logs in {log_dir})", sys.stderr)
        stack.start()
        for key in ("DJANGO_SETTINGS_MODULE", *(k for k in stack.env if k.startswith("LATTICE_"))):
            os.environ[key] = stack.env[key]
        yield stack.base_url, stack.timings_token, args.server_env
    finally:
        stack.stop()


def build_rows(
    snapshot: SnapshotResult, sockets: SocketResult, timings: dict[str, Any] | None
) -> list[Row]:
    """Turn the samples into table rows; budget rows use the method the budget names."""
    rows: list[Row] = []
    snapshot_server: list[float] = []
    if timings is not None:
        http = timings["http_ms"]
        snapshot_server = [http[rid] for rid in snapshot.request_ids if rid in http]
    rows.append(
        summarize(
            "snapshot (client round trip)",
            snapshot.client_ms,
            SNAPSHOT_BUDGET_MS,
            "HTTP/1.1 keep-alive, sequential, request sent -> body read, client clock",
        )
    )
    if snapshot_server:
        rows.append(
            summarize(
                "snapshot (server-side)",
                snapshot_server,
                None,
                "ASGI app called -> last body chunk handed to uvicorn, server clock",
            )
        )
    ack_server: list[float] = []
    broadcast_server: list[float] = []
    if timings is not None:
        acks, fanout = timings["ack_ms"], timings["broadcast_ms"]
        ack_server = [acks[key] for key in sockets.measured_keys if key in acks]
        for seq in sockets.measured_seqs:
            broadcast_server.extend(fanout.get(str(seq), ()))
    if ack_server:
        rows.append(
            summarize(
                "ws submit -> ack (server-side)",
                ack_server,
                ACK_BUDGET_MS,
                "op.submit frame received by the app -> op.ack handed to uvicorn, server clock",
            )
        )
    rows.append(
        summarize(
            "ws submit -> ack (client round trip)",
            sockets.ack_client_ms,
            None if ack_server else ACK_BUDGET_MS,
            "frame sent -> op.ack received, client clock"
            + ("" if ack_server else " (upper bound of the server-side time)"),
        )
    )
    rows.append(
        summarize(
            "broadcast to second client",
            sockets.broadcast_client_ms,
            BROADCAST_BUDGET_MS,
            "editor sends op.submit -> viewer socket receives op.broadcast, one client clock",
        )
    )
    if broadcast_server:
        rows.append(
            summarize(
                "broadcast (server-side)",
                broadcast_server,
                None,
                "op.submit received -> op.broadcast handed to uvicorn on the viewer socket",
            )
        )
    return rows


def run(args: argparse.Namespace) -> int:
    """Run the benchmark; return the exit status."""
    log_dir = args.log_dir or Path(tempfile.mkdtemp(prefix="lattice-bench-"))
    log_dir.mkdir(parents=True, exist_ok=True)
    started_at = datetime.now(UTC)
    with _target(args, log_dir) as (base_url, timings_token, overrides):
        _out(f"seeding a map with {args.nodes} nodes and {args.links} links", sys.stderr)
        data = seed(args.nodes, args.links, random.Random(args.seed))  # noqa: S311 - workload
        client = HttpClient(base_url, insecure=args.insecure)
        try:
            editor_token = log_in(client, data.editor_email, data.password)
            viewer_token = log_in(client, data.viewer_email, data.password)
            _out(f"snapshot: {args.snapshot_warmup} warm-up + {args.snapshot_requests}", sys.stderr)
            snapshot = bench_snapshot(
                client,
                editor_token,
                data,
                warmup=args.snapshot_warmup,
                requests=args.snapshot_requests,
            )

            def tickets() -> tuple[str, str]:
                return (
                    issue_ticket(client, editor_token, data.map_id),
                    issue_ticket(client, viewer_token, data.map_id),
                )

            _out(
                f"websocket: {args.op_warmup} warm-up + {args.ops} ops at {args.op_rate:g}/s",
                sys.stderr,
            )
            sockets = asyncio.run(bench_websocket(args, base_url, data, tickets, snapshot.document))
            timings = None if timings_token is None else fetch_server_timings(client, timings_token)
        finally:
            client.close()
    if sockets.rejects:
        reasons = sorted({str(reject.get("reason")) for reject in sockets.rejects})
        msg = f"{len(sockets.rejects)} operations were rejected ({', '.join(reasons)})"
        raise BenchError(msg)
    rows = build_rows(snapshot, sockets, timings)
    report: dict[str, Any] = {
        "started_at": started_at.isoformat(timespec="seconds"),
        "machine": machine_description(),
        "target": "local stack" if args.base_url is None else "external server",
        "server": {
            "settings": SETTINGS_MODULE if args.base_url is None else "as deployed",
            "overrides": overrides,
            "server_side_timings": timings is not None,
        },
        "workload": {
            "nodes": data.nodes,
            "links": data.links,
            "snapshot_warmup": args.snapshot_warmup,
            "snapshot_requests": args.snapshot_requests,
            "op_warmup": args.op_warmup,
            "ops": args.ops,
            "op_rate_per_second": args.op_rate,
            "op_pacing": "closed loop, one operation in flight, send interval >= 1/op_rate",
            "achieved_ops_per_second": round(
                (args.op_warmup + args.ops) / sockets.elapsed_seconds, 2
            ),
            "op_kinds": sockets.kinds,
            "server_rate_limit": overrides.get(
                "LATTICE_RATE_LIMIT_OPERATIONS_PER_SECOND", f"{SERVER_OPS_PER_SECOND:g}"
            )
            + "/s burst "
            + overrides.get("LATTICE_RATE_LIMIT_OPERATIONS_BURST", str(SERVER_OPS_BURST)),
        },
        "percentiles": "nearest rank",
        "results": [{**asdict(row), "budget": row.budget, "result": row.verdict} for row in rows],
    }
    _out(format_table(rows))
    _out()
    _out(
        f"pacing: {args.op_rate:g} ops/s requested, {report['workload']['achieved_ops_per_second']}"
        f" achieved; server rate limit {report['workload']['server_rate_limit']}"
        + (f"; overrides {overrides}" if overrides else "; no setting overrides")
    )
    _out("server-side timings: " + ("scripts.bench_asgi wrapper" if timings else "unavailable"))
    if args.json is not None:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    if args.markdown is not None:
        target = "local stack (uvicorn, PostgreSQL and Redis containers)"
        if args.base_url is not None:
            target = args.base_url
        markdown = format_markdown(
            rows, machine=report["machine"], target=target, workload=report["workload"]
        )
        with args.markdown.open("a", encoding="utf-8") as summary:
            summary.write(markdown + "\n")
    missed = [row for row in rows if row.passed is False]
    return EXIT_BUDGET if missed and args.enforce_budgets else EXIT_OK


def main(argv: Sequence[str] | None = None) -> int:
    """Entry point."""
    args = parse_args(argv)
    if args.op_rate > SERVER_OPS_PER_SECOND and "LATTICE_RATE_LIMIT_OPERATIONS_PER_SECOND" not in (
        args.server_env
    ):
        _out("warning: --op-rate is above the default server rate limit", sys.stderr)
    try:
        return run(args)
    except (BenchError, OSError, HTTPException, TimeoutError) as error:
        _out(f"error: {error}", sys.stderr)
        return EXIT_ERROR


if __name__ == "__main__":
    sys.path.insert(0, str(BACKEND_DIR))
    sys.exit(main())
