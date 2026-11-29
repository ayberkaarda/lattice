"""The specified legitimate client workload never trips the limits (deterministic clock).

25 s heartbeats, 10 Hz presence, an initial burst of 50 operations, 20
operations per second, then a dropped connection with 50 unacknowledged
submissions that the client resends after reconnecting, while the shared
user bucket is still depleted. The client backs off by the delay in each
RATE_LIMITED detail. Expected: no 4429, no duplicate commit, every
submission acknowledged exactly once with one seq.
"""

from __future__ import annotations

import re
import uuid
from typing import TYPE_CHECKING, Any

import pytest

from apps.operations.models import Operation
from apps.operations.tests.helpers import new_id
from apps.realtime import consumers
from apps.realtime.schemas import CloseCode
from apps.realtime.tests.helpers import communicator, next_output, socket_path, ticket_for
from apps.realtime.threads import in_db
from common import ratelimit

if TYPE_CHECKING:
    from channels.testing import WebsocketCommunicator

    from apps.realtime.tests.conftest import RealtimeWorld

pytestmark = pytest.mark.asyncio

_RETRY = re.compile(r"retry in ([0-9.]+) s")


class VirtualClock:
    """Monotonic seconds for the consumer and milliseconds for the token buckets."""

    def __init__(self) -> None:
        self.now = 1_000_000.0

    def monotonic(self) -> float:
        return self.now

    def millis(self) -> int:
        return round(self.now * 1000)


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> VirtualClock:
    virtual = VirtualClock()
    limiter = ratelimit.TokenBucketLimiter(clock=virtual.millis)
    monkeypatch.setattr(consumers, "time", virtual)
    monkeypatch.setattr(ratelimit, "get_limiter", lambda: limiter)
    virtual.limiter = limiter  # type: ignore[attr-defined]
    return virtual


class Client:
    """An honest client: unacked submissions are kept and resent after a reconnect."""

    def __init__(self, world: RealtimeWorld) -> None:
        self.world = world
        self.client_id = str(uuid.uuid4())
        self.next_seq = 0
        self.unacked: dict[int, dict[str, Any]] = {}
        self.acked: dict[int, int] = {}  # client_seq -> seq
        self.socket: WebsocketCommunicator | None = None

    async def connect(self) -> None:
        ticket = await ticket_for(self.world.editor, self.world.map)
        self.socket = communicator(socket_path(self.world.map, ticket))
        assert (await self.socket.connect())[0]
        hello = await self._next()
        assert hello["type"] == "hello", hello

    def frame(self) -> dict[str, Any]:
        self.next_seq += 1
        frame = {
            "type": "op.submit",
            "client_id": self.client_id,
            "client_seq": self.next_seq,
            "kind": "node.create",
            "payload": {
                "node_id": new_id(),
                "parent_id": str(self.world.root.pk),
                "after_id": None,
                "text": f"n{self.next_seq}",
                "style": {},
            },
        }
        self.unacked[self.next_seq] = frame
        return frame

    async def send(self, frame: dict[str, Any]) -> None:
        assert self.socket is not None
        await self.socket.send_json_to(frame)

    async def _next(self) -> dict[str, Any]:
        assert self.socket is not None
        output = await next_output(self.socket)
        assert output["type"] == "websocket.send", output  # never a close (4429)
        import json  # noqa: PLC0415

        frame: dict[str, Any] = json.loads(output["text"])
        return frame

    async def answers(self, count: int) -> float:
        """Read ``count`` answers; return the longest advertised back-off (0 if none)."""
        delay = 0.0
        for _ in range(count):
            frame = await self._next()
            if frame["type"] == "op.ack":
                seq = self.acked.setdefault(frame["client_seq"], frame["seq"])
                assert seq == frame["seq"], "one submission, one seq"
                self.unacked.pop(frame["client_seq"], None)
            elif frame["type"] == "op.reject":
                assert frame["reason"] == "RATE_LIMITED", frame
                match = _RETRY.search(frame["detail"])
                assert match is not None, frame
                delay = max(delay, float(match.group(1)))
            else:
                assert frame["type"] == "pong", frame
        return delay


async def test_the_legitimate_workload_is_never_closed_and_never_duplicated(
    world: RealtimeWorld, clock: VirtualClock
) -> None:
    client = Client(world)
    await client.connect()
    assert client.socket is not None

    # Heartbeats every 25 s.
    for _ in range(2):
        clock.now += 25
        await client.send({"type": "ping"})
        await client.answers(1)

    # A burst of 50, then 20 operations per second with 10 Hz presence for 2 s.
    for _ in range(50):
        await client.send(client.frame())
    assert await client.answers(50) == 0
    for _ in range(20):
        clock.now += 0.1
        await client.send({"type": "presence.update", "state": {"cursor": {"x": 1, "y": 2}}})
        for _ in range(2):
            await client.send(client.frame())
        assert await client.answers(2) == 0

    # 50 more submissions, then the connection drops before any answer is read.
    clock.now += 0.5
    for _ in range(50):
        await client.send(client.frame())
    await client.socket.disconnect()
    assert len(client.unacked) == 50

    # Reconnect at once (the user bucket is still depleted) and resend everything unacked.
    await client.connect()
    pending = sorted(client.unacked)
    for client_seq in pending:
        await client.send(client.unacked[client_seq])
    delay = await client.answers(len(pending))
    # Back off as told, then pace the rest at 20/s.
    while client.unacked:
        clock.now += max(delay, 0.1)
        batch = sorted(client.unacked)[:2]
        for client_seq in batch:
            await client.send(client.unacked[client_seq])
        delay = await client.answers(len(batch))
    await client.socket.disconnect()
    await clock.limiter.aclose()  # type: ignore[attr-defined]

    assert len(client.acked) == 140
    assert len(set(client.acked.values())) == 140
    assert await in_db(Operation.objects.count)() == 140


async def test_refusals_between_admitted_operations_still_close_with_4429(
    world: RealtimeWorld, clock: VirtualClock
) -> None:
    """Default rates and grace: 40 submissions/s into an exhausted bucket for over 10 s.

    About half of them are admitted as the bucket refills; the admitted ones
    must not keep renewing the grace of the refused ones.
    """
    client = Client(world)
    await client.connect()
    socket = client.socket
    assert socket is not None
    for _ in range(50):  # exhaust the burst
        await client.send(client.frame())
    assert await client.answers(50) == 0

    started = clock.now
    closed: dict[str, Any] | None = None
    while closed is None and clock.now - started < 12:
        clock.now += 0.025
        await client.send(client.frame())
        output = await next_output(socket)
        if output["type"] == "websocket.close":
            closed = output
    await clock.limiter.aclose()  # type: ignore[attr-defined]

    assert closed is not None, "never closed"
    assert closed["code"] == CloseCode.TOO_MANY_CONNECTIONS
    assert clock.now - started < 10
    await socket.disconnect()
