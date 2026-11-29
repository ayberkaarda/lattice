"""Frames holding escaped lone UTF-16 surrogates, deep nesting or unknown tags.

Each message type refuses them as the protocol specifies (contracts/ws-protocol.md),
and no refusal echoes the offending value: an unpaired surrogate cannot even be
encoded for the wire.
"""

from __future__ import annotations

import json
import uuid
from typing import TYPE_CHECKING, Any

import pytest

from apps.realtime.consumers import frame_text
from apps.realtime.schemas import CloseCode
from apps.realtime.tests.helpers import (
    close,
    create_frame,
    expect_close,
    open_socket,
    receive,
    receive_type,
    send,
)

if TYPE_CHECKING:
    from channels.testing import WebsocketCommunicator

    from apps.realtime.tests.conftest import RealtimeWorld

pytestmark = [pytest.mark.asyncio, pytest.mark.usefixtures("channel_sink")]

SURROGATE = "\\" + "ud800"  # a JSON escape of an unpaired surrogate
MARK = "MARK"


def _with_surrogate(frame: dict[str, Any]) -> str:
    return json.dumps(frame).replace(MARK, "x" + SURROGATE)


def _sendable(output: dict[str, Any]) -> None:
    json.dumps(output, ensure_ascii=False).encode()


async def _still_open(socket: WebsocketCommunicator) -> None:
    await send(socket, {"type": "ping"})
    await receive_type(socket, "pong")


async def test_a_renewal_with_a_defective_ticket_closes_with_4401(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)

    await send(socket, _with_surrogate({"type": "auth.renew", "ticket": MARK}))

    await expect_close(socket, CloseCode.AUTHENTICATION_FAILED)


@pytest.mark.parametrize("member", ["text", "kind"])
async def test_a_submission_with_a_valid_identity_gets_a_correlated_reject(
    world: RealtimeWorld, member: str
) -> None:
    socket, _ = await open_socket(world.editor, world.map)
    frame = create_frame(world.root, MARK, client_id=str(uuid.uuid4()), client_seq=7)
    if member == "kind":
        frame["kind"] = MARK

    await send(socket, _with_surrogate(frame))
    reject = await receive_type(socket, "op.reject")

    _sendable(reject)
    assert (reject["client_id"], reject["client_seq"]) == (frame["client_id"], 7)
    assert reject["reason"] == "INVALID_PAYLOAD"
    assert member in reject["detail"]
    await _still_open(socket)
    await close(socket)


async def test_an_unknown_kind_is_not_echoed(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)
    frame = create_frame(world.root, client_id=str(uuid.uuid4()), client_seq=1)
    frame["kind"] = "teleport.everything"

    await send(socket, frame)
    reject = await receive_type(socket, "op.reject")

    assert reject["reason"] == "INVALID_PAYLOAD"
    assert "teleport" not in reject["detail"]
    assert "kind" in reject["detail"]
    await close(socket)


async def test_rejected_submissions_do_not_count_toward_the_abuse_close(
    world: RealtimeWorld, timings: dict[str, int | float]
) -> None:
    timings["ABUSE_REJECTIONS"] = 2
    socket, _ = await open_socket(world.editor, world.map)

    for client_seq in range(1, 4):
        frame = create_frame(world.root, MARK, client_id=str(uuid.uuid4()), client_seq=client_seq)
        await send(socket, _with_surrogate(frame))
        assert (await receive_type(socket, "op.reject"))["reason"] == "INVALID_PAYLOAD"

    await _still_open(socket)
    await close(socket)


async def test_a_defective_type_is_an_unknown_type(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)

    await send(socket, _with_surrogate({"type": MARK}))
    error = await receive(socket)

    _sendable(error)
    assert error == {
        "type": "error",
        "reason": "INVALID_PAYLOAD",
        "detail": "Unknown message type.",
    }
    await _still_open(socket)
    await close(socket)


async def test_defective_types_count_toward_the_abuse_close(
    world: RealtimeWorld, timings: dict[str, int | float]
) -> None:
    timings["ABUSE_REJECTIONS"] = 2
    socket, _ = await open_socket(world.editor, world.map)

    for _ in range(2):
        await send(socket, _with_surrogate({"type": MARK}))
        await receive_type(socket, "error")

    # The second refusal reaches ABUSE_REJECTIONS: its error is followed by the close.
    await expect_close(socket, CloseCode.TOO_MANY_CONNECTIONS)


async def test_deep_nesting_gets_the_protocol_detail(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)
    deep = "[" * 100 + "]" * 100

    await send(socket, '{"type": "ping", "x": ' + deep + "}")
    error = await receive_type(socket, "error")

    assert error == {
        "type": "error",
        "reason": "INVALID_PAYLOAD",
        "detail": "A frame must be a JSON object.",
    }
    await _still_open(socket)
    await close(socket)


@pytest.mark.parametrize(
    "state",
    [
        {MARK: 0},
        {"cursor": {"x": 1, "y": 2, MARK: 0}},
        {"selection": [], "leakedmember": 0},
        {"cursor": {"x": 1, "y": 2, "leakedmember": {"deeper": 1}}},
    ],
    ids=["key", "nested-key", "plain-key", "plain-nested-key"],
)
async def test_presence_member_names_are_never_echoed(
    world: RealtimeWorld, state: dict[str, Any]
) -> None:
    socket, _ = await open_socket(world.viewer, world.map)

    await send(socket, _with_surrogate({"type": "presence.update", "state": state}))
    error = await receive_type(socket, "error")

    _sendable(error)
    assert error["reason"] == "INVALID_PAYLOAD"
    assert error["detail"].startswith("Invalid presence.update (")
    assert "leakedmember" not in error["detail"]
    assert "x" + SURROGATE not in json.dumps(error)
    await _still_open(socket)
    await close(socket)


@pytest.mark.parametrize("name", ["leakedmember", MARK])
async def test_submission_member_names_are_never_echoed(world: RealtimeWorld, name: str) -> None:
    socket, _ = await open_socket(world.editor, world.map)
    frame = create_frame(world.root, client_id=str(uuid.uuid4()), client_seq=1)
    frame["payload"][name] = 1

    await send(socket, _with_surrogate(frame))
    reject = await receive_type(socket, "op.reject")

    _sendable(reject)
    assert reject["reason"] == "INVALID_PAYLOAD"
    assert "leakedmember" not in reject["detail"]
    assert "x" + SURROGATE not in json.dumps(reject)
    assert "payload" in reject["detail"]
    await close(socket)


async def test_an_unencodable_outbound_frame_is_still_sent_as_valid_json() -> None:
    message = {"type": "error", "reason": "INVALID_PAYLOAD", "detail": "x" + chr(0xD800)}

    text = frame_text(message)

    text.encode()
    assert json.loads(text) == message
