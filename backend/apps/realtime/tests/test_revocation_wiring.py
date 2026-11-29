"""Every service that narrows who may use a map reaches the open sockets (specification 4.6).

These tests call the real services (not ``apps.realtime.revocation``
directly) with the default 60 s revalidation period, so a socket can only
learn about the change from the event the service publishes: without it an
idle socket would keep receiving broadcasts and an editing socket would stay
open.
"""

from __future__ import annotations

import json
import time
import uuid
from typing import TYPE_CHECKING, Any

import pytest

from apps.accounts import services as accounts
from apps.accounts.sessions import create_session, end_session
from apps.accounts.signals import sessions_revoked
from apps.maps import services as maps
from apps.maps.models import Map
from apps.operations.models import Operation
from apps.realtime.schemas import CloseCode
from apps.realtime.tests.helpers import TIMEOUT, close, create_frame, open_socket, send
from apps.realtime.threads import in_db
from apps.workspaces import services as workspaces
from apps.workspaces.models import Role, Workspace

if TYPE_CHECKING:
    from channels.testing import WebsocketCommunicator

    from apps.accounts.models import User
    from apps.realtime.tests.conftest import RealtimeWorld

pytestmark = [pytest.mark.asyncio, pytest.mark.usefixtures("channel_sink")]


async def _next(socket: WebsocketCommunicator, wait: float = TIMEOUT) -> dict[str, Any]:
    """The next output that is not a presence frame (presence is covered elsewhere)."""
    deadline = time.monotonic() + wait
    while True:
        output: dict[str, Any] = await socket.receive_output(max(deadline - time.monotonic(), 0))
        if output["type"] == "websocket.send" and str(
            json.loads(output["text"]).get("type", "")
        ).startswith("presence."):
            continue
        return output


async def receive_type(socket: WebsocketCommunicator, kind: str) -> dict[str, Any]:
    """The next non-presence frame, which must have ``type == kind``."""
    output = await _next(socket)
    assert output["type"] == "websocket.send", output
    frame: dict[str, Any] = json.loads(output["text"])
    assert frame["type"] == kind, frame
    return frame


async def closed_with(socket: WebsocketCommunicator, code: int) -> None:
    """The next non-presence output is a close with ``code`` (the socket stays readable)."""
    output = await _next(socket)
    assert (output["type"], output.get("code")) == ("websocket.close", code), output


async def expect_close(socket: WebsocketCommunicator, code: int) -> None:
    """:func:`closed_with`, then finish the application."""
    await closed_with(socket, code)
    await socket.disconnect()


async def expect_silence(socket: WebsocketCommunicator, seconds: float = 0.3) -> None:
    """Nothing but presence frames arrives within ``seconds`` (the application keeps running)."""
    deadline = time.monotonic() + seconds
    while (left := deadline - time.monotonic()) > 0:
        if await socket.receive_nothing(timeout=left, interval=0.02):
            return
        output = await socket.receive_output(TIMEOUT)
        if output["type"] != "websocket.send" or not str(
            json.loads(output["text"]).get("type", "")
        ).startswith("presence."):
            pytest.fail(f"unexpected output {output}")


def _frame(world: RealtimeWorld, client_seq: int = 1) -> dict[str, object]:
    return create_frame(world.root, "x", client_id=str(uuid.uuid4()), client_seq=client_seq)


async def _write_and_ack(world: RealtimeWorld, writer: WebsocketCommunicator) -> None:
    await send(writer, _frame(world))
    await receive_type(writer, "op.ack")
    await receive_type(writer, "op.broadcast")


async def _operations_by(user: User) -> int:
    return await in_db(Operation.objects.filter(actor=user).count)()


# ---------------------------------------------------------------- membership


async def test_removing_an_idle_member_closes_the_socket_before_the_next_broadcast(
    world: RealtimeWorld,
) -> None:
    removed, _ = await open_socket(world.viewer, world.map)
    writer, _ = await open_socket(world.editor, world.map)

    await in_db(workspaces.remove_member)(
        workspace_id=world.workspace.pk, actor=world.owner, user_id=world.viewer.pk
    )
    await closed_with(removed, CloseCode.FORBIDDEN)

    await _write_and_ack(world, writer)
    await expect_silence(removed)
    await close(removed, writer)


async def test_removing_an_editing_member_closes_the_socket_and_accepts_no_more_ops(
    world: RealtimeWorld,
) -> None:
    socket, _ = await open_socket(world.editor, world.map)
    await _write_and_ack(world, socket)

    await in_db(workspaces.remove_member)(
        workspace_id=world.workspace.pk, actor=world.owner, user_id=world.editor.pk
    )

    await expect_close(socket, CloseCode.FORBIDDEN)
    assert await _operations_by(world.editor) == 1


async def test_leaving_closes_the_sockets_of_the_member_who_left(world: RealtimeWorld) -> None:
    leaving, _ = await open_socket(world.editor, world.map)
    staying, _ = await open_socket(world.other, world.map)

    await in_db(workspaces.remove_member)(
        workspace_id=world.workspace.pk, actor=world.editor, user_id=world.editor.pk
    )

    await expect_close(leaving, CloseCode.FORBIDDEN)
    await send(staying, {"type": "ping"})
    await receive_type(staying, "pong")
    await close(staying)


async def test_a_role_change_downgrades_an_editing_socket_in_place(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)
    writer, _ = await open_socket(world.other, world.map)

    await in_db(workspaces.change_member_role)(
        workspace_id=world.workspace.pk,
        actor=world.owner,
        user_id=world.editor.pk,
        role=Role.VIEWER,
    )
    assert (await receive_type(socket, "hello"))["role"] == "viewer"

    await send(socket, _frame(world))
    assert (await receive_type(socket, "op.reject"))["reason"] == "FORBIDDEN"
    assert await _operations_by(world.editor) == 0
    # The downgraded member keeps reading.
    await _write_and_ack(world, writer)
    await receive_type(socket, "op.broadcast")
    await close(socket, writer)


async def test_deleting_the_workspace_closes_every_members_socket(world: RealtimeWorld) -> None:
    sockets = [
        (await open_socket(user, world.map))[0]
        for user in (world.owner, world.editor, world.viewer)
    ]

    await in_db(workspaces.delete_workspace)(workspace_id=world.workspace.pk, actor=world.owner)

    for socket in sockets:
        await expect_close(socket, CloseCode.FORBIDDEN)
    assert not await in_db(Workspace.objects.filter(pk=world.workspace.pk).exists)()


# ---------------------------------------------------------------- map


async def test_archiving_through_the_service_closes_every_socket_of_the_map(
    world: RealtimeWorld,
) -> None:
    sockets = [(await open_socket(user, world.map))[0] for user in (world.editor, world.viewer)]

    await in_db(maps.archive_map)(map_id=world.map.pk, actor=world.owner)

    for socket in sockets:
        await expect_close(socket, CloseCode.MAP_ARCHIVED)
    assert await _operations_by(world.editor) == 0


async def test_archiving_an_archived_map_again_sends_nothing(world: RealtimeWorld) -> None:
    await in_db(maps.archive_map)(map_id=world.map.pk, actor=world.owner)
    await in_db(maps.unarchive_map)(map_id=world.map.pk, actor=world.owner)
    socket, _ = await open_socket(world.editor, world.map)

    await in_db(maps.unarchive_map)(map_id=world.map.pk, actor=world.owner)

    await expect_silence(socket)
    await close(socket)
    assert (await in_db(Map.objects.get)(pk=world.map.pk)).archived_at is None


# ---------------------------------------------------------------- account and sessions


async def test_deactivating_an_idle_account_closes_its_sockets_before_the_next_broadcast(
    world: RealtimeWorld,
) -> None:
    deactivated, _ = await open_socket(world.viewer, world.map)
    writer, _ = await open_socket(world.editor, world.map)

    assert await in_db(accounts.deactivate_user)(world.viewer.pk)
    await closed_with(deactivated, CloseCode.AUTHENTICATION_FAILED)

    await _write_and_ack(world, writer)
    await expect_silence(deactivated)
    await close(deactivated, writer)


async def test_deactivating_an_editing_account_accepts_no_more_ops(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)
    await _write_and_ack(world, socket)

    assert await in_db(accounts.deactivate_user)(world.editor.pk)

    await expect_close(socket, CloseCode.AUTHENTICATION_FAILED)
    assert await _operations_by(world.editor) == 1
    assert not await in_db(accounts.deactivate_user)(world.editor.pk)


async def test_the_realtime_receiver_of_revoked_sessions_is_connected() -> None:
    # No suite may drop it: logout and password changes rely on it (lookup key = dispatch uid).
    keys = [entry[0][0] for entry in sessions_revoked.receivers]
    assert "realtime.sessions_revoked" in keys


async def test_logout_closes_the_sockets_of_that_session(world: RealtimeWorld) -> None:
    issued = await in_db(create_session)(world.viewer)
    socket, _ = await open_socket(world.viewer, world.map, session_id=issued.session_id)
    writer, _ = await open_socket(world.editor, world.map)

    await in_db(end_session)(issued.refresh)
    await closed_with(socket, CloseCode.AUTHENTICATION_FAILED)

    await _write_and_ack(world, writer)
    await expect_silence(socket)
    await close(socket, writer)


async def test_a_password_change_closes_every_socket_of_the_user(world: RealtimeWorld) -> None:
    password = "correct horse battery staple 42"
    replacement = "another long passphrase 1337"
    user = world.editor

    def set_known_password() -> None:
        user.set_password(password)
        user.save(update_fields=["password"])

    await in_db(set_known_password)()
    sockets = [(await open_socket(user, world.map))[0] for _ in range(2)]

    await in_db(accounts.change_password)(
        user=user, current_password=password, new_password=replacement
    )

    for socket in sockets:
        await expect_close(socket, CloseCode.AUTHENTICATION_FAILED)
