"""Frames of an open socket: ping, op.submit, ack, reject, broadcast and the watermark."""

from __future__ import annotations

import json
import uuid
from typing import TYPE_CHECKING, Any

import pytest
from rest_framework.test import APIClient

from apps.operations.models import Operation
from apps.realtime.schemas import (
    MAX_FRAME_BYTES,
    OP_BROADCAST_ADAPTER,
    CloseCode,
    ErrorMessage,
    OpAckMessage,
    OpRejectMessage,
    PongMessage,
)
from apps.realtime.tests.helpers import (
    close,
    create_frame,
    expect_close,
    expect_silence,
    open_socket,
    receive,
    receive_type,
    send,
)
from apps.realtime.threads import in_db
from apps.workspaces.tests.helpers import auth

if TYPE_CHECKING:
    from channels.testing import WebsocketCommunicator
    from pytest_django.fixtures import Settings

    from apps.realtime.tests.conftest import RealtimeWorld

pytestmark = [pytest.mark.asyncio, pytest.mark.usefixtures("channel_sink")]


def _client_id() -> str:
    return str(uuid.uuid4())


def _operations() -> int:
    return Operation.objects.count()


async def _submit_create(
    socket: WebsocketCommunicator, world: RealtimeWorld, text: str = ""
) -> dict[str, Any]:
    frame = create_frame(world.root, text, client_id=_client_id(), client_seq=1)
    await send(socket, frame)
    return frame


# ---------------------------------------------------------------- ping


async def test_ping_is_answered_with_the_map_version(world: RealtimeWorld) -> None:
    socket, hello = await open_socket(world.viewer, world.map)

    await send(socket, {"type": "ping"})
    pong = await receive_type(socket, "pong")

    PongMessage.model_validate_json(json.dumps(pong))
    assert pong == {"type": "pong", "version": hello["version"]}
    await close(socket)


async def test_the_watermark_reveals_a_dropped_broadcast(
    world: RealtimeWorld, settings: Settings
) -> None:
    writer, _ = await open_socket(world.editor, world.map)
    reader, hello = await open_socket(world.other, world.map)
    # The broadcast of the next operation is lost (a failed sink, a full channel).
    settings.LATTICE_OPERATION_SINK = "apps.operations.broadcast.DiscardingSink"

    await _submit_create(writer, world, "lost")
    ack = await receive_type(writer, "op.ack")
    await expect_silence(reader)

    await send(reader, {"type": "ping"})
    pong = await receive_type(reader, "pong")
    assert pong["version"] == ack["seq"] > hello["version"]
    # The watermark tells the reader to catch up; catch-up returns the operation.
    client = APIClient()
    response = await in_db(client.get)(
        f"/api/v1/maps/{world.map.pk}/operations/?since={hello['version']}",
        **await in_db(auth)(world.other),
    )
    assert response.status_code == 200
    assert response.json()["results"] == [ack["op"]]
    await close(writer, reader)


# ---------------------------------------------------------------- op.submit


async def test_an_accepted_operation_is_acked_and_broadcast_to_every_socket(
    world: RealtimeWorld,
) -> None:
    writer, _ = await open_socket(world.editor, world.map)
    reader, _ = await open_socket(world.other, world.map)
    viewer, _ = await open_socket(world.viewer, world.map)

    frame = await _submit_create(writer, world, "hello")
    ack = await receive_type(writer, "op.ack")

    OpAckMessage.model_validate_json(json.dumps(ack))
    assert (ack["client_id"], ack["client_seq"]) == (frame["client_id"], 1)
    assert ack["seq"] == ack["op"]["seq"] == 1
    assert ack["op"]["payload"] == frame["payload"]
    assert ack["op"]["result"]["node"]["position"]
    expected = {"type": "op.broadcast", **ack["op"]}
    for socket in (writer, reader, viewer):
        broadcast = await receive_type(socket, "op.broadcast")
        OP_BROADCAST_ADAPTER.validate_json(json.dumps(broadcast))
        assert broadcast == expected
    await close(writer, reader, viewer)


async def test_rest_undo_and_redo_reach_the_sockets(world: RealtimeWorld) -> None:
    reader, _ = await open_socket(world.viewer, world.map)
    client = APIClient()
    headers = await in_db(auth)(world.editor)
    body = create_frame(world.root, "rest", client_id=_client_id(), client_seq=1)
    del body["type"]

    created = await in_db(client.post)(f"/api/v1/maps/{world.map.pk}/operations/", body, **headers)
    undo_body = {"client_id": _client_id(), "client_seq": 1, "expected_target_seq": 1}
    undone = await in_db(client.post)(f"/api/v1/maps/{world.map.pk}/undo/", undo_body, **headers)
    redo_body = {"client_id": _client_id(), "client_seq": 1, "expected_target_seq": 2}
    redone = await in_db(client.post)(f"/api/v1/maps/{world.map.pk}/redo/", redo_body, **headers)

    statuses = (created.status_code, undone.status_code, redone.status_code)
    assert statuses == (201, 201, 201), redone.content
    first = await receive_type(reader, "op.broadcast")
    second = await receive_type(reader, "op.broadcast")
    third = await receive_type(reader, "op.broadcast")
    assert first == {"type": "op.broadcast", **created.json()}
    assert second == {"type": "op.broadcast", **undone.json()}
    assert third == {"type": "op.broadcast", **redone.json()}
    assert second["undo_of_seq"] == 1
    assert (third["redo_of_seq"], third["kind"]) == (2, "node.restore")
    await close(reader)


async def test_viewers_cannot_submit(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.viewer, world.map)

    frame = await _submit_create(socket, world, "nope")
    reject = await receive_type(socket, "op.reject")

    OpRejectMessage.model_validate_json(json.dumps(reject))
    assert reject == {
        "type": "op.reject",
        "client_id": frame["client_id"],
        "client_seq": 1,
        "reason": "FORBIDDEN",
        "detail": "Viewers cannot submit operations.",
    }
    assert await in_db(_operations)() == 0
    await close(socket)


async def test_a_conflicting_edit_is_rejected_with_the_current_state(
    world: RealtimeWorld,
) -> None:
    first, _ = await open_socket(world.editor, world.map)
    second, _ = await open_socket(world.other, world.map)
    await _submit_create(first, world, "start")
    node_id = (await receive_type(first, "op.ack"))["op"]["payload"]["node_id"]
    await receive_type(first, "op.broadcast")
    await receive_type(second, "op.broadcast")

    def edit(text: str, client_id: str) -> dict[str, Any]:
        return {
            "type": "op.submit",
            "client_id": client_id,
            "client_seq": 1,
            "kind": "node.update_text",
            "payload": {"node_id": node_id, "text": text, "prev_version": 1},
        }

    await send(first, edit("first wins", _client_id()))
    await receive_type(first, "op.ack")
    await send(second, edit("too late", second_id := _client_id()))
    # The loser gets the winner's broadcast and its own reject, in either order.
    frames = {frame["type"]: frame for frame in [await receive(second), await receive(second)]}
    winner, reject = frames["op.broadcast"], frames["op.reject"]

    OpRejectMessage.model_validate_json(json.dumps(reject))
    assert reject["client_id"] == second_id
    assert reject["reason"] == "VERSION_CONFLICT"
    assert reject["current"]["text"] == "first wins"
    assert reject["current"]["version"] == winner["result"]["version"] == 2
    await close(first, second)


async def test_a_resubmission_is_acked_again_and_not_broadcast_twice(
    world: RealtimeWorld,
) -> None:
    writer, _ = await open_socket(world.editor, world.map)
    reader, _ = await open_socket(world.other, world.map)
    frame = await _submit_create(writer, world, "once")
    ack = await receive_type(writer, "op.ack")
    await receive_type(writer, "op.broadcast")
    await receive_type(reader, "op.broadcast")

    await send(writer, frame)
    again = await receive_type(writer, "op.ack")

    assert again == ack
    await expect_silence(reader)
    await expect_silence(writer)
    assert await in_db(_operations)() == 1
    # Same identity, different payload.
    await send(writer, {**frame, "payload": {**frame["payload"], "text": "changed"}})
    mismatch = await receive_type(writer, "op.reject")
    assert mismatch["reason"] == "IDEMPOTENCY_MISMATCH"
    await close(writer, reader)


async def test_invalid_submissions_are_rejected_with_field_details(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)
    frame = create_frame(world.root, client_id=_client_id(), client_seq=3)
    frame["payload"]["parent_id"] = "not-a-uuid"

    await send(socket, frame)
    reject = await receive_type(socket, "op.reject")

    assert reject["reason"] == "INVALID_PAYLOAD"
    assert reject["client_seq"] == 3
    assert "payload.parent_id" in reject["detail"]
    await close(socket)


async def test_too_long_text_is_a_limit_rejection(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)

    await _submit_create(socket, world, "x" * 2001)
    reject = await receive_type(socket, "op.reject")

    OpRejectMessage.model_validate_json(json.dumps(reject))
    assert reject["reason"] == "LIMIT_EXCEEDED"
    assert (reject["limit"], reject["maximum"]) == ("MAX_NODE_TEXT_LENGTH", 2000)
    await close(socket)


async def test_an_unknown_parent_is_rejected_by_the_service(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)
    frame = create_frame(str(uuid.uuid4()), client_id=_client_id(), client_seq=1)

    await send(socket, frame)
    reject = await receive_type(socket, "op.reject")

    assert reject["reason"] == "NOT_FOUND"
    # The re-read authorization still holds: the socket stays open.
    await send(socket, {"type": "ping"})
    await receive_type(socket, "pong")
    await close(socket)


@pytest.mark.parametrize(
    ("frame", "detail"),
    [
        ("not json", "A frame must be a JSON object."),
        ("[1, 2]", "A frame must be a JSON object."),
        (json.dumps({"type": "teleport"}), "Unknown message type."),
        (json.dumps({"kind": "node.create"}), "A frame needs a string type."),
        (json.dumps({"type": "ping", "extra": 1}), "ping has no members besides type."),
        (
            json.dumps({"type": "op.submit", "client_id": "x", "client_seq": 1}),
            "op.submit needs a valid client_id and client_seq.",
        ),
    ],
    ids=["text", "array", "unknown", "untyped", "ping-extra", "identity"],
)
async def test_unprocessable_frames_get_an_error(
    world: RealtimeWorld, frame: str, detail: str
) -> None:
    socket, _ = await open_socket(world.editor, world.map)

    await send(socket, frame)
    error = await receive_type(socket, "error")

    ErrorMessage.model_validate_json(json.dumps(error))
    assert error == {"type": "error", "reason": "INVALID_PAYLOAD", "detail": detail}
    # The connection survives a bad frame.
    await send(socket, {"type": "ping"})
    await receive_type(socket, "pong")
    await close(socket)


async def test_a_malformed_presence_update_gets_an_error(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.viewer, world.map)

    await send(socket, {"type": "presence.update", "cursor": {"x": 1, "y": 2}})
    error = await receive_type(socket, "error")

    assert error["reason"] == "INVALID_PAYLOAD"
    assert "state" in error["detail"]
    await close(socket)


async def test_binary_frames_close_the_socket(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)

    await socket.send_to(bytes_data=b"\x00\x01")

    await expect_close(socket, CloseCode.UNSUPPORTED_DATA)


async def test_frames_above_64_kb_close_the_socket(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)
    frame = create_frame(world.root, client_id=_client_id(), client_seq=1)
    frame["padding"] = "x" * MAX_FRAME_BYTES

    await send(socket, frame)

    await expect_close(socket, CloseCode.MESSAGE_TOO_BIG)
    assert await in_db(_operations)() == 0
