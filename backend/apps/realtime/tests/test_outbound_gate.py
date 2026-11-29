"""The outbound gate under lost revocation state, mid-hello revocations, leases and joins."""

from __future__ import annotations

import asyncio
import uuid
from typing import TYPE_CHECKING, Any, cast

import pytest
import redis
from channels.layers import get_channel_layer
from django.db import transaction

from apps.realtime import consumers, revocation, sockets, store
from apps.realtime.groups import map_group, user_group
from apps.realtime.presence import PresenceStore
from apps.realtime.revocation import RevocationReason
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
from apps.workspaces.models import Membership, Role

if TYPE_CHECKING:
    from channels.testing import WebsocketCommunicator

    from apps.realtime.tests.conftest import RealtimeWorld

pytestmark = [pytest.mark.asyncio, pytest.mark.usefixtures("channel_sink", "held_events")]


@pytest.fixture
def held_events() -> None:
    """Drop every revocation event on the channel layer (a lost or late notification)."""
    layer = get_channel_layer()
    original = layer.group_send

    async def filtered(group: str, message: dict[str, Any]) -> None:
        if message.get("type") == "realtime.revalidate":
            return
        await original(group, message)

    layer.group_send = filtered


def _remove(world: RealtimeWorld, user_id: uuid.UUID) -> None:
    with transaction.atomic():
        Membership.objects.filter(workspace=world.workspace, user_id=user_id).delete()
        revocation.notify_user(user_id, RevocationReason.MEMBERSHIP_CHANGED)


def _user_key(world: RealtimeWorld) -> str:
    return revocation.generation_key(user_group(world.viewer.pk))


async def _expect_no_content(socket: WebsocketCommunicator, code: int) -> None:
    output = await next_output(socket, presence=True)
    assert (output["type"], output.get("code")) == ("websocket.close", code), output
    await socket.disconnect()


async def _leak_attempt(world: RealtimeWorld, writer: WebsocketCommunicator) -> None:
    await send(writer, {"type": "presence.update", "state": {"cursor": {"x": 3, "y": 4}}})
    await send(writer, create_frame(world.root, "x", client_id=str(uuid.uuid4()), client_seq=1))
    await receive_type(writer, "op.ack")


# ---------------------------------------------------------------- lost revocation state


async def test_a_lost_generation_key_is_unknown_not_unchanged(world: RealtimeWorld) -> None:
    removed, _ = await open_socket(world.viewer, world.map)
    writer, _ = await open_socket(world.editor, world.map)
    await receive_type(removed, "presence.snapshot")

    await in_db(_remove)(world, world.viewer.pk)
    store.client().delete(_user_key(world))  # Redis lost the revocation state
    await _leak_attempt(world, writer)

    await _expect_no_content(removed, CloseCode.FORBIDDEN)
    await close(writer)


async def test_a_recreated_generation_never_repeats_a_cached_one(world: RealtimeWorld) -> None:
    await in_db(revocation.notify_user)(world.viewer.pk, RevocationReason.MEMBERSHIP_CHANGED)
    removed, _ = await open_socket(world.viewer, world.map)  # caches the current generation
    writer, _ = await open_socket(world.editor, world.map)
    await receive_type(removed, "presence.snapshot")

    await in_db(_remove)(world, world.viewer.pk)
    store.client().delete(_user_key(world))
    # An unrelated later revocation recreates the key.
    await in_db(revocation.notify_user)(world.viewer.pk, RevocationReason.MEMBERSHIP_CHANGED)
    await _leak_attempt(world, writer)

    await _expect_no_content(removed, CloseCode.FORBIDDEN)
    await close(writer)


async def test_a_failed_generation_write_does_not_keep_serving_content(
    world: RealtimeWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    removed, _ = await open_socket(world.viewer, world.map)
    writer, _ = await open_socket(world.editor, world.map)
    await receive_type(removed, "presence.snapshot")
    client = store.client()
    original_set, original_incr = client.set, client.incr

    def failing_set(name: str, *args: Any, **kwargs: Any) -> Any:  # noqa: ANN401
        if ":gen:" in str(name):
            raise redis.ConnectionError
        return original_set(name, *args, **kwargs)

    def failing_incr(name: str, *args: Any, **kwargs: Any) -> Any:  # noqa: ANN401
        if ":gen:" in str(name):
            raise redis.ConnectionError
        return original_incr(name, *args, **kwargs)

    monkeypatch.setattr(client, "set", failing_set)
    monkeypatch.setattr(client, "incr", failing_incr)
    monkeypatch.setattr(client, "pipeline", lambda *_, **__: _FailingPipeline())

    await in_db(_remove)(world, world.viewer.pk)
    await _leak_attempt(world, writer)

    await _expect_no_content(removed, CloseCode.FORBIDDEN)
    await close(writer)


class _FailingPipeline:
    def __getattr__(self, name: str) -> Any:  # noqa: ANN401
        def call(*_: object, **__: object) -> Any:  # noqa: ANN401
            if name == "execute":
                raise redis.ConnectionError
            return self

        return call


# ---------------------------------------------------------------- hello


async def test_a_removal_while_hello_reads_presence_sends_no_hello(
    world: RealtimeWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    original = consumers.MapConsumer._read_presence  # noqa: SLF001
    paused = False

    async def read_after_removal(self: consumers.MapConsumer) -> list[dict[str, Any]]:
        nonlocal paused
        if not paused:
            paused = True
            await in_db(_remove)(world, world.viewer.pk)
            # Published after the removal: must never reach the removed member.
            PresenceStore().join(world.map.pk, "late-entry", user_id=world.editor.pk, state={})
        return await original(self)

    monkeypatch.setattr(consumers.MapConsumer, "_read_presence", read_after_removal)
    socket = communicator(socket_path(world.map, await ticket_for(world.viewer, world.map)))
    assert (await socket.connect())[0]

    await _expect_no_content(socket, CloseCode.FORBIDDEN)


async def test_a_removal_while_a_role_change_hello_is_built_sends_no_hello(
    world: RealtimeWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    socket, _ = await open_socket(world.viewer, world.map)
    original = consumers.MapConsumer._read_presence  # noqa: SLF001

    removed = False

    async def read_after_removal(self: consumers.MapConsumer) -> list[dict[str, Any]]:
        nonlocal removed
        if not removed:
            removed = True
            await in_db(_remove)(world, world.viewer.pk)
        return await original(self)

    def promote() -> None:
        with transaction.atomic():
            Membership.objects.filter(user=world.viewer).update(role=Role.EDITOR)

    monkeypatch.setattr(consumers.MapConsumer, "_read_presence", read_after_removal)
    await in_db(promote)()
    # The role change is noticed by the periodic or event re-read; force it.
    await in_db(revocation.notify_map)(world.map.pk, RevocationReason.MAP_ARCHIVED)
    await send(socket, {"type": "ping"})

    await _expect_no_content(socket, CloseCode.FORBIDDEN)


# ---------------------------------------------------------------- leases


async def test_the_socket_closes_when_its_lease_expires_unconfirmed(
    world: RealtimeWorld, timings: dict[str, int | float], monkeypatch: pytest.MonkeyPatch
) -> None:
    timings["SOCKET_LEASE_SECONDS"] = 0.6  # fractional: Redis must hold 600 ms, not 0
    timings["CONTROL_FRAMES_PER_SECOND"] = timings["CONTROL_FRAME_BURST"] = 100
    socket, _ = await open_socket(world.editor, world.map)

    def unreachable(*_: object) -> bool:
        raise store.RealtimeUnavailable

    monkeypatch.setattr(sockets, "refresh", unreachable)
    client = store.client()
    key = sockets.sockets_key(world.editor.pk)
    (member,) = cast("list[bytes]", client.zrange(key, 0, -1))
    score = client.zscore(key, member)
    assert score is not None
    seconds, micros = client.time()
    loop = asyncio.get_running_loop()
    # Redis expiry of the lease, on the event loop's clock.
    redis_expiry = loop.time() + (score - (seconds * 1000 + micros // 1000)) / 1000
    closed: dict[str, Any] | None = None
    while closed is None and loop.time() < redis_expiry + 2:
        sent_at = loop.time()
        await send(socket, {"type": "ping"})
        output = await next_output(socket)
        if output["type"] == "websocket.close":
            closed = output
        else:
            # A pong (content) only while Redis still holds the lease.
            assert sent_at < redis_expiry, output
        await asyncio.sleep(0.05)

    assert closed is not None
    assert closed["code"] == CloseCode.TRY_AGAIN_LATER
    # Closed at the Redis expiry, not long before or after it.
    assert redis_expiry - 0.3 < loop.time() < redis_expiry + 0.3
    await socket.disconnect()


# ---------------------------------------------------------------- partial joins


async def test_a_failed_second_group_join_leaves_no_group_behind(
    world: RealtimeWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    layer = get_channel_layer()
    original = layer.group_add
    joined: list[tuple[str, str]] = []

    async def second_fails(group: str, channel: str) -> None:
        if joined:
            raise RuntimeError
        await original(group, channel)
        joined.append((group, channel))

    monkeypatch.setattr(layer, "group_add", second_fails)
    socket = communicator(socket_path(world.map, await ticket_for(world.editor, world.map)))
    await socket.send_input({"type": "websocket.connect"})
    with pytest.raises(RuntimeError):
        await socket.wait(3)

    ((group, channel),) = joined
    assert group in {map_group(world.map.pk), user_group(world.editor.pk)}
    members = store.client().zrange(layer._group_key(group), 0, -1)  # noqa: SLF001
    assert channel.encode() not in members
