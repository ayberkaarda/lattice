"""Smoke tests of the benchmark helpers (no server, database or Redis needed)."""

from __future__ import annotations

import asyncio
import json
import random
import uuid
from typing import TYPE_CHECKING, Any

import pytest

from scripts import bench_asgi, bench_operations

if TYPE_CHECKING:
    from collections.abc import MutableMapping


class TestPercentile:
    def test_nearest_rank_on_one_to_hundred(self) -> None:
        values = [float(value) for value in range(100, 0, -1)]
        assert bench_operations.percentile(values, 50) == 50.0
        assert bench_operations.percentile(values, 95) == 95.0
        assert bench_operations.percentile(values, 99) == 99.0
        assert bench_operations.percentile(values, 100) == 100.0

    def test_small_samples_round_the_rank_up(self) -> None:
        values = [10.0, 20.0, 30.0, 40.0]
        assert bench_operations.percentile(values, 50) == 20.0
        assert bench_operations.percentile(values, 95) == 40.0
        assert bench_operations.percentile([7.0], 1) == 7.0

    @pytest.mark.parametrize("pct", [0, -1, 100.5])
    def test_rejects_out_of_range_percent(self, pct: float) -> None:
        with pytest.raises(ValueError, match="pct"):
            bench_operations.percentile([1.0], pct)

    def test_rejects_empty_sample(self) -> None:
        with pytest.raises(ValueError, match="empty"):
            bench_operations.percentile([], 50)


class TestSummary:
    def test_budget_pass_fail_and_info(self) -> None:
        values = [float(value) for value in range(1, 101)]
        assert bench_operations.summarize("a", values, 96.0, "m").passed is True
        assert bench_operations.summarize("a", values, 95.0, "m").passed is False
        info = bench_operations.summarize("a", values, None, "m")
        assert info.passed is None
        assert (info.n, info.p50, info.p95, info.p99, info.max) == (100, 50, 95, 99, 100)

    def test_table_lists_every_row(self) -> None:
        rows = [
            bench_operations.summarize("snapshot", [1.0, 2.0], 150.0, "m"),
            bench_operations.summarize("slow", [500.0], 80.0, "m"),
            bench_operations.summarize("extra", [3.0], None, "m"),
        ]
        lines = bench_operations.format_table(rows).splitlines()
        assert lines[0].split()[:2] == ["metric", "n"]
        assert lines[2].endswith("pass")
        assert lines[3].endswith("FAIL")
        assert "p95 < 80 ms" in lines[3]
        assert lines[4].endswith("info")
        assert len({len(line) for line in lines}) == 1


class TestArguments:
    def test_defaults_are_the_specified_sample_sizes(self) -> None:
        args = bench_operations.parse_args([])
        assert (args.nodes, args.snapshot_requests, args.ops) == (2_000, 200, 1_000)
        assert args.snapshot_warmup > 0
        assert args.op_rate < bench_operations.SERVER_OPS_PER_SECOND
        assert args.base_url is None
        assert args.server_env == {}
        assert args.json is None

    def test_options(self) -> None:
        args = bench_operations.parse_args(
            [
                "--server-env",
                "LATTICE_RATE_LIMIT_OPERATIONS_PER_SECOND=200",
                "--server-env",
                "LATTICE_RATE_LIMIT_OPERATIONS_BURST=500",
                "--op-rate",
                "100",
                "--json",
                "out/bench.json",
            ]
        )
        assert args.server_env == {
            "LATTICE_RATE_LIMIT_OPERATIONS_PER_SECOND": "200",
            "LATTICE_RATE_LIMIT_OPERATIONS_BURST": "500",
        }
        assert args.op_rate == 100.0
        assert args.json.as_posix() == "out/bench.json"

    @pytest.mark.parametrize(
        "argv",
        [
            ["--base-url", "ftp://localhost"],
            ["--base-url", "http://localhost:8000/api"],
            ["--base-url", "http://localhost", "--server-env", "A=1"],
            ["--timings-token", "abc"],
            ["--server-env", "novalue"],
            ["--ops", "0"],
            ["--op-rate", "0"],
            ["--op-rate", "inf"],
            ["--snapshot-warmup", "-1"],
            ["--nodes", "1"],
        ],
    )
    def test_invalid_combinations_exit(self, argv: list[str]) -> None:
        with pytest.raises(SystemExit) as error:
            bench_operations.parse_args(argv)
        assert error.value.code == 2

    def test_base_url_mode(self) -> None:
        args = bench_operations.parse_args(
            ["--base-url", "https://localhost:58443", "--timings-token", "t", "--insecure"]
        )
        assert args.base_url == "https://localhost:58443"
        assert args.insecure is True


def test_websocket_url_follows_the_scheme() -> None:
    assert (
        bench_operations.websocket_url("http://127.0.0.1:8000", "m", "t")
        == "ws://127.0.0.1:8000/ws/maps/m/?ticket=t"
    )
    assert bench_operations.websocket_url("https://example.test", "m", "t").startswith(
        "wss://example.test/ws/maps/m/"
    )


def test_build_content_is_one_tree_with_bounded_fanout() -> None:
    content = bench_operations.build_content(2_000, 100, random.Random(3))  # noqa: S311
    nodes = content["nodes"]
    assert len(nodes) == 2_000
    assert [node["parent_id"] for node in nodes].count(None) == 1
    ids = {node["id"] for node in nodes}
    children: dict[object, int] = {}
    for node in nodes:
        if node["parent_id"] is not None:
            assert node["parent_id"] in ids
            children[node["parent_id"]] = children.get(node["parent_id"], 0) + 1
    assert max(children.values()) <= max(bench_operations.ROOT_FANOUT, bench_operations.FANOUT)
    links = content["links"]
    assert len(links) == 100
    assert all(link["source_id"] != link["target_id"] for link in links)
    assert len({(link["source_id"], link["target_id"]) for link in links}) == 100


class TestOperationMix:
    def snapshot(self) -> dict[str, Any]:
        return {"nodes": [{"id": str(uuid.uuid4()), "version": 1} for _ in range(5)]}

    def test_is_deterministic_and_well_formed(self) -> None:
        snapshot = self.snapshot()
        first = bench_operations.OperationMix(snapshot, random.Random(9))  # noqa: S311
        second = bench_operations.OperationMix(snapshot, random.Random(9))  # noqa: S311
        frames = [first.submission(seq) for seq in range(1, 50)]
        kinds = [frame["kind"] for frame in frames]
        assert kinds == [second.submission(seq)["kind"] for seq in range(1, 50)]
        assert set(kinds) == {"node.create", "node.update_text", "node.update_style"}
        assert all(frame["type"] == "op.submit" for frame in frames)
        assert [frame["client_seq"] for frame in frames] == list(range(1, 50))

    def test_tracks_versions_from_canonical_operations(self) -> None:
        mix = bench_operations.OperationMix(self.snapshot(), random.Random(1))  # noqa: S311
        node_id, sibling = list(mix.versions)[:2]
        mix.acknowledge(
            {"kind": "node.update_text", "payload": {"node_id": node_id}, "result": {"version": 4}}
        )
        created = str(uuid.uuid4())
        mix.acknowledge(
            {
                "kind": "node.create",
                "payload": {"node_id": created},
                "result": {
                    "node": {"id": created, "version": 1},
                    "rebalanced": [{"node_id": sibling, "position": "V", "version": 3}],
                },
            }
        )
        assert mix.versions[node_id] == 4
        assert mix.versions[created] == 1
        assert mix.versions[sibling] == 3


# ---------------------------------------------------------------- timing wrapper

Message = dict[str, Any]


def _text(frame: dict[str, Any]) -> Message:
    return {"type": "websocket.send", "text": json.dumps(frame)}


def test_wrapper_times_ack_and_broadcast_on_other_sockets() -> None:
    store = bench_asgi.TimingStore()
    gate = asyncio.Event()

    async def app(scope: MutableMapping[str, Any], receive: Any, send: Any) -> None:  # noqa: ANN401
        if scope["role"] == "editor":
            await receive()
            # The broadcast may reach the sockets before the ack is sent.
            gate.set()
            await send(_text({"type": "op.broadcast", "seq": 7}))
            await send(_text({"type": "op.ack", "client_id": "c", "client_seq": 1, "seq": 7}))
        else:
            await gate.wait()
            await send(_text({"type": "op.broadcast", "seq": 7}))

    middleware = bench_asgi.TimingMiddleware(app, token="secret", store=store)  # noqa: S106

    async def scenario() -> dict[str, Any]:
        submit = {"type": "op.submit", "client_id": "c", "client_seq": 1}
        frames = [{"type": "websocket.receive", "text": json.dumps(submit)}]

        async def receive() -> Message:
            return frames.pop(0)

        async def send(message: MutableMapping[str, Any]) -> None:
            del message

        await asyncio.gather(
            middleware({"type": "websocket", "role": "viewer"}, receive, send),
            middleware({"type": "websocket", "role": "editor"}, receive, send),
        )
        return store.export()

    document = asyncio.run(scenario())
    assert set(document["ack_ms"]) == {"c:1"}
    assert document["ack_ms"]["c:1"] >= 0
    assert len(document["broadcast_ms"]["7"]) == 1
    assert store.ack == {}


def _http_scope(path: str, headers: list[tuple[bytes, bytes]]) -> dict[str, Any]:
    return {"type": "http", "path": path, "headers": headers}


def test_wrapper_times_tagged_requests_and_guards_the_timings_path() -> None:
    calls: list[str] = []

    async def app(scope: MutableMapping[str, Any], receive: Any, send: Any) -> None:  # noqa: ANN401
        del receive
        calls.append(scope["path"])
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"a", "more_body": True})
        await send({"type": "http.response.body", "body": b"b"})

    middleware = bench_asgi.TimingMiddleware(app, token="secret")  # noqa: S106
    sent: list[Message] = []

    async def receive() -> Message:
        return {"type": "http.request", "body": b""}

    async def send(message: MutableMapping[str, Any]) -> None:
        sent.append(dict(message))

    async def scenario() -> None:
        await middleware(_http_scope("/a", [(b"x-request-id", b"bench-1")]), receive, send)
        await middleware(_http_scope("/b", [(b"x-request-id", b"other")]), receive, send)
        await middleware(_http_scope("/c", []), receive, send)
        await middleware(
            _http_scope(bench_asgi.TIMINGS_PATH, [(b"x-bench-token", b"wrong")]), receive, send
        )
        await middleware(
            _http_scope(bench_asgi.TIMINGS_PATH, [(b"X-Bench-Token", b"secret")]), receive, send
        )

    asyncio.run(scenario())
    assert calls == ["/a", "/b", "/c"]
    statuses = [message["status"] for message in sent if message["type"] == "http.response.start"]
    assert statuses[-2:] == [403, 200]
    document = json.loads(sent[-1]["body"])
    assert set(document["http_ms"]) == {"bench-1"}


def test_wrapper_without_token_passes_the_timings_path_through() -> None:
    seen: list[str] = []

    async def app(scope: MutableMapping[str, Any], receive: Any, send: Any) -> None:  # noqa: ANN401
        del receive, send
        seen.append(scope["type"])

    middleware = bench_asgi.TimingMiddleware(app, token=None)

    async def noop() -> Message:
        return {}

    async def discard(message: MutableMapping[str, Any]) -> None:
        del message

    asyncio.run(middleware(_http_scope(bench_asgi.TIMINGS_PATH, []), noop, discard))
    asyncio.run(middleware({"type": "lifespan"}, noop, discard))
    assert seen == ["http", "lifespan"]


def test_build_rows_prefers_server_side_ack_timing() -> None:
    snapshot = bench_operations.SnapshotResult([5.0, 6.0], ["r1", "r2"], {})
    sockets = bench_operations.SocketResult(
        ack_client_ms=[10.0, 12.0],
        broadcast_client_ms=[11.0, 13.0],
        measured_keys=["c:1", "c:2"],
        measured_seqs=[1, 2],
    )
    timings = {
        "http_ms": {"r1": 4.0, "r2": 5.0, "warmup": 99.0},
        "ack_ms": {"c:1": 8.0, "c:2": 9.0},
        "broadcast_ms": {"1": [8.5], "2": [9.5]},
    }
    with_server = bench_operations.build_rows(snapshot, sockets, timings)
    by_metric = {row.metric: row for row in with_server}
    assert by_metric["ws submit -> ack (server-side)"].budget_ms == 80.0
    assert by_metric["ws submit -> ack (client round trip)"].budget_ms is None
    assert by_metric["snapshot (server-side)"].max == 5.0
    assert by_metric["broadcast (server-side)"].n == 2

    client_only = {row.metric: row for row in bench_operations.build_rows(snapshot, sockets, None)}
    assert client_only["ws submit -> ack (client round trip)"].budget_ms == 80.0
    assert "upper bound" in client_only["ws submit -> ack (client round trip)"].method
    assert set(client_only) == {
        "snapshot (client round trip)",
        "ws submit -> ack (client round trip)",
        "broadcast to second client",
    }


class _FakeProbe:
    """Stands in for a socket whose ``bind(("127.0.0.1", 0))`` gets the next port."""

    def __init__(self, ports: list[int], opened: list[_FakeProbe]) -> None:
        self.port = ports.pop(0)
        self.closed = False
        opened.append(self)

    def bind(self, _: object) -> None:
        pass

    def getsockname(self) -> tuple[str, int]:
        return ("127.0.0.1", self.port)

    def close(self) -> None:
        self.closed = True


class TestLocalPorts:
    def test_reserved_ports_are_the_test_stack_defaults(self) -> None:
        reserved = bench_operations.reserved_ports({})
        assert {55432, 56379, 58000, 58025, 51025, 58443} <= reserved

    def test_reserved_ports_follow_overrides(self) -> None:
        reserved = bench_operations.reserved_ports(
            {"LATTICE_TEST_DB_PORT": "61000", "LATTICE_TEST_EDGE_PORT": "not-a-port"}
        )
        assert 61000 in reserved
        assert 55432 not in reserved
        assert 58443 in reserved

    def test_free_port_never_returns_a_reserved_port(self, monkeypatch: pytest.MonkeyPatch) -> None:
        ports = [55432, 58443, 50123]
        opened: list[_FakeProbe] = []
        monkeypatch.setattr("socket.socket", lambda *_: _FakeProbe(ports, opened))
        assert bench_operations.free_port({55432, 58443}) == 50123
        assert len(opened) == 3
        assert all(probe.closed for probe in opened)


def test_markdown_report_lists_rows_runner_and_sample_sizes() -> None:
    rows = [
        bench_operations.summarize("snapshot (client round trip)", [10.0, 20.0], 150.0, "m"),
        bench_operations.summarize("slow | piped", [500.0], 80.0, "m"),
    ]
    text = bench_operations.format_markdown(
        rows,
        machine={"cpu": "Example CPU", "logical_cpus": 4, "os": "Linux", "python": "3.14"},
        target="https://localhost:58443",
        workload={"nodes": 2000, "snapshot_requests": 200, "ops": 1000},
    )
    lines = text.splitlines()
    assert lines[0].startswith("### ")
    assert "| metric | n | p50 ms | p95 ms | p99 ms | max ms | budget | result |" in lines
    assert "| snapshot (client round trip) | 2 | 10.00 | 20.00 | 20.00 | 20.00 |" in text
    assert "| p95 < 150 ms | pass |" in text
    assert r"slow \| piped" in text
    assert "**FAIL**" in text
    assert "Example CPU" in text
    assert "4 logical CPUs" in text
    assert "https://localhost:58443" in text
    assert "2000 nodes" in text
