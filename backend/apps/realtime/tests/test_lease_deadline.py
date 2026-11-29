"""The socket's lease deadline never outlives the lease Redis holds for it.

Redis starts a lease when its script runs; the consumer must count from
before the call, not from when the answer arrived, and must confirm the
lease again after any wait inside the outbound gate.
"""

from __future__ import annotations

import asyncio
import json
import math
import threading
import time
import uuid
from typing import TYPE_CHECKING, Any

import pytest

from apps.realtime import consumers, revocation, sockets, store
from apps.realtime.presence import PresenceStore
from apps.realtime.schemas import CloseCode
from apps.realtime.tests.helpers import (
    close,
    communicator,
    create_frame,
    next_output,
    open_socket,
    receive_type,
    send,
    socket_path,
    ticket_for,
)
from apps.realtime.threads import in_db

if TYPE_CHECKING:
    from collections.abc import Mapping

    from channels.testing import WebsocketCommunicator

    from apps.realtime.tests.conftest import RealtimeWorld

pytestmark = [pytest.mark.asyncio, pytest.mark.usefixtures("channel_sink")]

_LEASE = 1.0


def _seconds_until_redis_expiry(user_id: uuid.UUID, connection: str) -> float:
    """Seconds from now until Redis drops ``connection``'s lease."""
    client = store.client()
    score = client.zscore(sockets.sockets_key(user_id), connection)
    assert score is not None, "Redis holds no lease for the connection"
    seconds, micros = client.time()
    return (score - (seconds * 1000 + micros // 1000)) / 1000


def _operations_by(user_id: uuid.UUID) -> int:
    from apps.operations.models import Operation  # noqa: PLC0415

    return Operation.objects.filter(actor_id=user_id).count()


async def test_a_slow_admission_answer_does_not_extend_the_lease(
    world: RealtimeWorld, timings: dict[str, int | float], monkeypatch: pytest.MonkeyPatch
) -> None:
    timings["SOCKET_LEASE_SECONDS"] = _LEASE
    timings["MAX_SOCKETS_PER_USER"] = 1
    real_acquire = sockets.acquire
    original: list[str] = []

    def acquire(user_id: uuid.UUID, connection: str) -> bool:
        if not original:
            original.append(connection)
            admitted = real_acquire(user_id, connection)
            time.sleep(0.5)  # the answer arrives late; Redis already counts
            return admitted
        if connection == original[0]:
            raise store.RealtimeUnavailable  # later refreshes fail
        return real_acquire(user_id, connection)

    monkeypatch.setattr(sockets, "acquire", acquire)
    socket, _ = await open_socket(world.editor, world.map)

    # At Redis expiry a replacement takes the only slot.
    await asyncio.sleep(_seconds_until_redis_expiry(world.editor.pk, original[0]) + 0.05)
    replacement, _ = await open_socket(world.editor, world.map)
    await send(socket, create_frame(world.root, "x", client_id=str(uuid.uuid4()), client_seq=1))

    output = await next_output(socket, presence=True)
    assert (output["type"], output.get("code")) == ("websocket.close", CloseCode.TRY_AGAIN_LATER), (
        output
    )
    await socket.disconnect()
    assert await in_db(_operations_by)(world.editor.pk) == 0
    await close(replacement)


async def test_a_generation_read_across_expiry_does_not_send(
    world: RealtimeWorld, timings: dict[str, int | float], monkeypatch: pytest.MonkeyPatch
) -> None:
    timings["SOCKET_LEASE_SECONDS"] = _LEASE
    real_acquire, real_generations = sockets.acquire, revocation.generations
    original: list[str] = []

    def acquire(user_id: uuid.UUID, connection: str) -> bool:
        if not original:
            original.append(connection)
            return real_acquire(user_id, connection)
        if connection == original[0]:
            time.sleep(1.5)  # Redis hangs, then fails
            raise store.RealtimeUnavailable
        return real_acquire(user_id, connection)

    monkeypatch.setattr(sockets, "acquire", acquire)
    socket, _ = await open_socket(world.editor, world.map)
    writer, _ = await open_socket(world.other, world.map)
    await receive_type(socket, "presence.snapshot")
    armed = True

    def generations(user_id: uuid.UUID, map_id: uuid.UUID) -> Any:  # noqa: ANN401
        nonlocal armed
        if armed and user_id == world.editor.pk:
            armed = False
            # Paused until after the lease expired in Redis.
            time.sleep(_seconds_until_redis_expiry(user_id, original[0]) + 0.2)
        return real_generations(user_id, map_id)

    monkeypatch.setattr(revocation, "generations", generations)
    await send(writer, create_frame(world.root, "x", client_id=str(uuid.uuid4()), client_seq=1))
    await receive_type(writer, "op.ack")

    output = await next_output(socket, presence=True)
    assert (output["type"], output.get("code")) == ("websocket.close", CloseCode.TRY_AGAIN_LATER), (
        output
    )
    await socket.disconnect()
    await close(writer)


# ---------------------------------------------------------------- presence


async def _presence_ids(socket: WebsocketCommunicator, seconds: float) -> set[str]:
    """Connection ids named in the presence frames ``socket`` receives within ``seconds``."""
    seen: set[str] = set()
    deadline = time.monotonic() + seconds
    while (left := deadline - time.monotonic()) > 0:
        if await socket.receive_nothing(timeout=left, interval=0.02):
            break
        frame = json.loads((await socket.receive_output(1))["text"])
        if frame["type"] == "presence.snapshot":
            seen.update(entry["connection_id"] for entry in frame["presence"])
        elif frame["type"] == "presence.update":
            seen.add(frame["connection_id"])
    return seen


async def test_an_admission_answered_after_the_lease_never_joins_presence(
    world: RealtimeWorld, timings: dict[str, int | float], monkeypatch: pytest.MonkeyPatch
) -> None:
    timings["SOCKET_LEASE_SECONDS"] = _LEASE
    timings["MAX_SOCKETS_PER_USER"] = 1
    observer, observer_hello = await open_socket(world.other, world.map)
    real_acquire = sockets.acquire
    original: list[str] = []
    leased = threading.Event()

    def acquire(user_id: uuid.UUID, connection: str) -> bool:
        if not original and user_id == world.editor.pk:
            admitted = real_acquire(user_id, connection)
            original.append(connection)
            leased.set()
            time.sleep(_LEASE + 1)  # answered long after the whole lease
            return admitted
        return real_acquire(user_id, connection)

    monkeypatch.setattr(sockets, "acquire", acquire)
    late = communicator(socket_path(world.map, await ticket_for(world.editor, world.map)))
    assert (await late.connect())[0]
    assert await asyncio.to_thread(leased.wait, 3)
    # The expired slot is taken by a replacement before the late answer arrives.
    await asyncio.sleep(_seconds_until_redis_expiry(world.editor.pk, original[0]) + 0.05)
    replacement, replacement_hello = await open_socket(world.editor, world.map)

    output = await next_output(late, wait=4, presence=True)
    assert (output["type"], output.get("code")) == (
        "websocket.close",
        CloseCode.TOO_MANY_CONNECTIONS,
    ), output
    await late.disconnect()

    announced = await _presence_ids(observer, 0.5)
    known = {observer_hello["connection_id"], replacement_hello["connection_id"]}
    assert announced <= known, announced - known
    stored = {entry.connection_id for entry in PresenceStore().snapshot(world.map.pk)}
    assert stored <= known
    await close(observer, replacement)


async def test_a_heartbeat_refresh_across_expiry_does_not_rejoin(
    world: RealtimeWorld, timings: dict[str, int | float], monkeypatch: pytest.MonkeyPatch
) -> None:
    timings["SOCKET_LEASE_SECONDS"] = _LEASE
    real_acquire = sockets.acquire
    original: list[str] = []

    def acquire(user_id: uuid.UUID, connection: str) -> bool:
        if not original:
            original.append(connection)
            return real_acquire(user_id, connection)
        if connection == original[0]:
            raise store.RealtimeUnavailable  # later refreshes fail
        return real_acquire(user_id, connection)

    monkeypatch.setattr(sockets, "acquire", acquire)
    socket, hello = await open_socket(world.editor, world.map)
    connection_id = hello["connection_id"]
    PresenceStore().leave(world.map.pk, connection_id)  # its entry expired meanwhile
    joins_after_expiry: list[str] = []
    real_refresh, real_join = PresenceStore.arefresh, PresenceStore.ajoin
    expired = False

    async def paused_refresh(self: PresenceStore, map_id: object, connection: str) -> bool:
        nonlocal expired
        await asyncio.sleep(_seconds_until_redis_expiry(world.editor.pk, original[0]) + 0.2)
        expired = True
        return await real_refresh(self, map_id, connection)

    async def recording_join(
        self: PresenceStore,
        map_id: object,
        connection: str,
        *,
        user_id: object,
        state: Mapping[str, object] | None = None,
    ) -> None:
        if expired:
            joins_after_expiry.append(connection)
        await real_join(self, map_id, connection, user_id=user_id, state=state)

    monkeypatch.setattr(PresenceStore, "arefresh", paused_refresh)
    monkeypatch.setattr(PresenceStore, "ajoin", recording_join)
    await send(socket, {"type": "ping"})

    output = await next_output(socket, presence=True)
    assert (output["type"], output.get("code")) == ("websocket.close", CloseCode.TRY_AGAIN_LATER), (
        output
    )
    await socket.disconnect()
    assert joins_after_expiry == []


# ---------------------------------------------------------------- millisecond quantization


class _Clock:
    """A controlled monotonic clock for the consumer."""

    def __init__(self, now: float) -> None:
        self.now = now

    def monotonic(self) -> float:
        return self.now


async def test_the_local_deadline_ends_no_later_than_the_quantized_redis_expiry(
    world: RealtimeWorld, timings: dict[str, int | float], monkeypatch: pytest.MonkeyPatch
) -> None:
    timings["SOCKET_LEASE_SECONDS"] = 0.6004  # Redis keeps 600 ms
    clock = _Clock(1_000.0003)  # a sub-millisecond phase
    monkeypatch.setattr(consumers, "time", clock)
    expiry_ms: list[int] = []
    consumer: list[consumers.MapConsumer] = []

    def acquire(user_id: uuid.UUID, connection: str) -> bool:
        del user_id, connection
        if expiry_ms:
            raise store.RealtimeUnavailable  # confirmation fails
        clock.now += 0.0002  # sub-millisecond request latency
        # What the script does: server time floored to ms plus the lease in ms.
        expiry_ms.append(math.floor(clock.now * 1000) + round(0.6004 * 1000))
        return True

    real_hello = consumers.MapConsumer._send_hello  # noqa: SLF001

    async def hello(self: consumers.MapConsumer) -> None:
        consumer.append(self)
        await real_hello(self)

    monkeypatch.setattr(sockets, "acquire", acquire)
    monkeypatch.setattr(consumers.MapConsumer, "_send_hello", hello)
    socket, _ = await open_socket(world.editor, world.map)

    clock.now = expiry_ms[0] / 1000  # the authoritative expiry
    assert not consumer[0]._lease_held()  # noqa: SLF001
    await send(socket, {"type": "ping"})
    output = await next_output(socket, presence=True)
    assert (output["type"], output.get("code")) == ("websocket.close", CloseCode.TRY_AGAIN_LATER), (
        output
    )
    await socket.disconnect()
