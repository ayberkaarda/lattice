"""Hardening of open sockets: sessions, the outbound gate, odd frames, budgets and leases."""

from __future__ import annotations

import asyncio
import datetime as dt
import uuid
from typing import TYPE_CHECKING, Any

import pytest
from channels.layers import get_channel_layer
from django.db import transaction
from django.utils import timezone

from apps.accounts.models import AuthSession, RevokeReason
from apps.operations.models import Operation
from apps.realtime import access, consumers, revocation, sockets, store
from apps.realtime.presence import PresenceStore
from apps.realtime.revocation import RevocationReason
from apps.realtime.schemas import CloseCode
from apps.realtime.tests.helpers import (
    close,
    communicator,
    create_frame,
    expect_close,
    next_output,
    open_socket,
    receive_type,
    send,
    session_of,
    socket_path,
    ticket_for,
)
from apps.realtime.threads import in_db
from apps.workspaces.models import Membership

if TYPE_CHECKING:
    from channels.testing import WebsocketCommunicator

    from apps.realtime.tests.conftest import RealtimeWorld

pytestmark = [pytest.mark.asyncio, pytest.mark.usefixtures("channel_sink")]


def _frame(world: RealtimeWorld, client_seq: int = 1) -> dict[str, Any]:
    return create_frame(world.root, "x", client_id=str(uuid.uuid4()), client_seq=client_seq)


def _operations() -> int:
    return Operation.objects.count()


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


# ---------------------------------------------------------------- sessions


async def test_an_operation_after_a_silent_session_revocation_is_refused(
    world: RealtimeWorld,
) -> None:
    session = await session_of(world.editor)
    socket, _ = await open_socket(world.editor, world.map, session_id=session)
    await in_db(AuthSession.objects.filter(pk=session).update)(
        revoked_at=timezone.now(), revoke_reason=RevokeReason.LOGOUT
    )

    await send(socket, _frame(world))

    await expect_close(socket, CloseCode.AUTHENTICATION_FAILED)
    assert await in_db(_operations)() == 0


async def test_an_operation_after_the_session_expired_is_refused(world: RealtimeWorld) -> None:
    session = await session_of(world.editor)
    socket, _ = await open_socket(world.editor, world.map, session_id=session)
    await in_db(AuthSession.objects.filter(pk=session).update)(
        expires_at=timezone.now() - dt.timedelta(seconds=1)
    )

    await send(socket, _frame(world))

    await expect_close(socket, CloseCode.AUTHENTICATION_FAILED)
    assert await in_db(_operations)() == 0


async def test_the_socket_closes_when_its_session_expires(world: RealtimeWorld) -> None:
    session = await session_of(world.editor)
    await in_db(AuthSession.objects.filter(pk=session).update)(
        expires_at=timezone.now() + dt.timedelta(seconds=0.6)
    )
    socket, _ = await open_socket(world.editor, world.map, session_id=session)

    await expect_close(socket, CloseCode.AUTHENTICATION_FAILED, wait=3)


async def test_auth_renew_must_stay_on_the_same_session(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)
    other_session = await session_of(world.editor)

    await send(
        socket,
        {"type": "auth.renew", "ticket": await ticket_for(world.editor, world.map, other_session)},
    )

    await expect_close(socket, CloseCode.AUTHENTICATION_FAILED)


# ---------------------------------------------------------------- outbound gate


def _remove_silently(world: RealtimeWorld) -> None:
    with transaction.atomic():
        Membership.objects.filter(workspace=world.workspace, user=world.viewer).delete()
        revocation.notify_user(world.viewer.pk, RevocationReason.MEMBERSHIP_CHANGED)


@pytest.mark.usefixtures("held_events")
async def test_a_removed_member_gets_no_content_while_its_cache_is_fresh(
    world: RealtimeWorld,
) -> None:
    removed, _ = await open_socket(world.viewer, world.map)
    writer, _ = await open_socket(world.editor, world.map)
    await receive_type(removed, "presence.snapshot")  # the writer joined, before removal
    await in_db(_remove_silently)(world)

    await send(writer, {"type": "presence.update", "state": {"cursor": {"x": 1, "y": 1}}})
    await send(writer, _frame(world))
    await receive_type(writer, "op.ack")

    output = await next_output(removed, presence=True)
    assert (output["type"], output.get("code")) == ("websocket.close", CloseCode.FORBIDDEN), output
    await removed.disconnect()
    await close(writer)


async def test_a_removal_between_the_access_check_and_hello_sends_no_hello(
    world: RealtimeWorld, monkeypatch: pytest.MonkeyPatch, held_events: None
) -> None:
    del held_events
    original = access.check_access

    def check_then_remove(**kwargs: uuid.UUID) -> access.Access:
        found = original(**kwargs)
        _remove_silently(world)
        return found

    monkeypatch.setattr(consumers, "check_access", check_then_remove)
    socket = communicator(socket_path(world.map, await ticket_for(world.viewer, world.map)))
    assert (await socket.connect())[0]

    output = await next_output(socket, presence=True)
    assert (output["type"], output.get("code")) == ("websocket.close", CloseCode.FORBIDDEN), output
    await socket.disconnect()


# ---------------------------------------------------------------- malformed frames, cleanup


@pytest.mark.parametrize(
    "frame",
    ['{"type": []}', '{"type": {}}', '{"type": 5}', "[" * 30_000 + "]" * 30_000],
    ids=["array", "object", "number", "deep"],
)
async def test_odd_frames_are_rejected_without_ending_the_consumer(
    world: RealtimeWorld, frame: str
) -> None:
    socket, _ = await open_socket(world.editor, world.map)

    await socket.send_to(text_data=frame)
    error = await receive_type(socket, "error")

    assert error["reason"] == "INVALID_PAYLOAD"
    await send(socket, {"type": "ping"})
    await receive_type(socket, "pong")
    await close(socket)


def _lease_holders(world: RealtimeWorld) -> int:
    return int(store.client().zcard(sockets.sockets_key(world.editor.pk)))


async def test_a_crashing_handler_still_cleans_up(
    world: RealtimeWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    socket, hello = await open_socket(world.editor, world.map)

    async def crash(*_: object) -> None:
        raise RuntimeError

    monkeypatch.setattr(consumers.MapConsumer, "_on_ping", crash)
    await send(socket, {"type": "ping"})
    with pytest.raises(RuntimeError):
        await socket.wait(3)

    assert _lease_holders(world) == 0
    entries = PresenceStore().snapshot(world.map.pk)
    assert hello["connection_id"] not in {entry.connection_id for entry in entries}


async def test_a_failing_cleanup_step_does_not_skip_the_others(
    world: RealtimeWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    socket, _ = await open_socket(world.editor, world.map)

    async def broken(*_: object, **__: object) -> None:
        raise RuntimeError

    monkeypatch.setattr(PresenceStore, "aleave", broken)
    monkeypatch.setattr(get_channel_layer(), "group_discard", broken)

    await socket.disconnect()

    assert _lease_holders(world) == 0


# ---------------------------------------------------------------- frame budget


async def test_a_ping_flood_is_bounded_and_closes_the_socket(
    world: RealtimeWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = 0
    original = access.map_version

    def counted(map_id: uuid.UUID) -> int:
        nonlocal calls
        calls += 1
        return original(map_id)

    monkeypatch.setattr(consumers, "map_version", counted)
    socket, _ = await open_socket(world.viewer, world.map)

    for _ in range(300):
        await send(socket, {"type": "ping"})

    await _closed_with(socket, CloseCode.TOO_MANY_CONNECTIONS)
    assert calls <= 20


async def _closed_with(socket: WebsocketCommunicator, code: int) -> None:
    while True:
        output = await next_output(socket, presence=True)
        if output["type"] == "websocket.close":
            assert output.get("code") == code, output
            await socket.disconnect()
            return


async def test_a_flood_of_malformed_frames_closes_the_socket(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.viewer, world.map)

    for _ in range(100):
        await socket.send_to(text_data="nope")

    await _closed_with(socket, CloseCode.TOO_MANY_CONNECTIONS)


async def test_a_flood_of_viewer_operations_closes_the_socket(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.viewer, world.map)

    for client_seq in range(1, 101):
        await send(socket, _frame(world, client_seq))

    await _closed_with(socket, CloseCode.TOO_MANY_CONNECTIONS)
    assert await in_db(_operations)() == 0


async def test_ordinary_heartbeats_presence_and_editing_are_not_throttled(
    world: RealtimeWorld,
) -> None:
    socket, _ = await open_socket(world.editor, world.map)
    watcher, _ = await open_socket(world.other, world.map)

    # Two seconds of 10 Hz presence with a ping and an operation every 0.5 s.
    for tick in range(20):
        await send(socket, {"type": "presence.update", "state": {"cursor": {"x": tick, "y": 0}}})
        await receive_type(watcher, "presence.update")
        if tick % 5 == 0:
            await send(socket, {"type": "ping"})
            await receive_type(socket, "pong")
            await send(socket, _frame(world, tick + 1))
            await receive_type(socket, "op.ack")
            await receive_type(socket, "op.broadcast")
            await receive_type(watcher, "op.broadcast")
        await asyncio.sleep(0.1)
    await close(socket, watcher)


# ---------------------------------------------------------------- leases


async def test_sockets_that_lost_their_lease_cannot_exceed_the_limit(
    world: RealtimeWorld, timings: dict[str, int | float]
) -> None:
    timings["MAX_SOCKETS_PER_USER"] = 2
    originals = [(await open_socket(world.editor, world.map))[0] for _ in range(2)]
    # Redis lost the lease set (restart, eviction).
    store.client().delete(sockets.sockets_key(world.editor.pk))
    replacements = [(await open_socket(world.editor, world.map))[0] for _ in range(2)]

    await in_db(revocation.notify_user)(world.editor.pk, RevocationReason.MEMBERSHIP_CHANGED)

    for socket in originals:
        await _closed_with(socket, CloseCode.TOO_MANY_CONNECTIONS)
    assert _lease_holders(world) == 2
    await close(*replacements)


async def test_without_readable_generations_every_message_is_checked_in_postgresql(
    world: RealtimeWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    reader, _ = await open_socket(world.viewer, world.map)
    writer, _ = await open_socket(world.editor, world.map)
    await receive_type(reader, "presence.snapshot")
    checks = 0
    original = access.check_access

    def counted(**kwargs: uuid.UUID) -> access.Access:
        nonlocal checks
        checks += 1
        return original(**kwargs)

    def unreadable(*_: object) -> tuple[int, int]:
        raise store.RealtimeUnavailable

    monkeypatch.setattr(consumers, "check_access", counted)
    monkeypatch.setattr(revocation, "generations", unreadable)

    await send(writer, _frame(world))
    await receive_type(writer, "op.ack")
    await receive_type(reader, "op.broadcast")

    assert checks >= 2  # the writer's ack and the reader's broadcast
    await close(reader, writer)
