"""Helpers for the realtime tests: tickets, sockets and frames."""

from __future__ import annotations

import asyncio
import json
import time
from typing import TYPE_CHECKING, Any, Final

from channels.testing import WebsocketCommunicator

from apps.accounts.sessions import create_session
from apps.operations.tests.helpers import new_id
from apps.realtime import tickets
from apps.realtime.threads import in_db
from config.asgi import application

if TYPE_CHECKING:
    import uuid

    from apps.accounts.models import User
    from apps.maps.models import Map, Node

ORIGIN: Final = b"http://localhost:4200"
TIMEOUT: Final = 3.0


async def session_of(user: User) -> uuid.UUID:
    """Start a new session for ``user`` and return its id."""
    issued = await in_db(create_session)(user)
    return issued.session_id


async def ticket_for(user: User, target: Map, session_id: uuid.UUID | None = None) -> str:
    """Issue a ticket for ``user`` on ``target`` (a fresh session unless given)."""
    session = session_id if session_id is not None else await session_of(user)
    return await in_db(tickets.issue)(user_id=user.pk, session_id=session, map_id=target.pk)


def communicator(
    path: str, *, origin: bytes | None = ORIGIN, headers: list[tuple[bytes, bytes]] | None = None
) -> WebsocketCommunicator:
    """A communicator for ``path`` through the full ASGI application."""
    sent = list(headers or [])
    if origin is not None:
        sent.append((b"origin", origin))
    return WebsocketCommunicator(application, path, headers=sent)


def socket_path(target: Map | uuid.UUID, ticket: str | None) -> str:
    """``ws/maps/{id}/?ticket=...``."""
    map_id = getattr(target, "pk", target)
    query = "" if ticket is None else f"?ticket={ticket}"
    return f"/ws/maps/{map_id}/{query}"


async def open_socket(
    user: User, target: Map, *, session_id: uuid.UUID | None = None
) -> tuple[WebsocketCommunicator, dict[str, Any]]:
    """Open an authorized socket and return it with its ``hello``."""
    ticket = await ticket_for(user, target, session_id)
    socket = communicator(socket_path(target, ticket))
    connected, _ = await socket.connect(timeout=TIMEOUT)
    assert connected
    hello = await receive(socket)
    assert hello["type"] == "hello", hello
    return socket, hello


def _is_presence(output: dict[str, Any]) -> bool:
    if output["type"] != "websocket.send" or "text" not in output:
        return False
    return str(json.loads(output["text"]).get("type", "")).startswith("presence.")


async def next_output(
    socket: WebsocketCommunicator, wait: float = TIMEOUT, *, presence: bool = False
) -> dict[str, Any]:
    """The next ASGI output; presence frames are skipped unless ``presence``."""
    deadline = time.monotonic() + wait
    while True:
        output: dict[str, Any] = await socket.receive_output(max(deadline - time.monotonic(), 0))
        if presence or not _is_presence(output):
            return output


async def receive(
    socket: WebsocketCommunicator, wait: float = TIMEOUT, *, presence: bool = False
) -> dict[str, Any]:
    """Return the next JSON frame (presence frames skipped unless ``presence``)."""
    output = await next_output(socket, wait, presence=presence)
    assert output["type"] == "websocket.send", output
    frame: dict[str, Any] = json.loads(output["text"])
    return frame


async def receive_type(
    socket: WebsocketCommunicator, kind: str, wait: float = TIMEOUT
) -> dict[str, Any]:
    """Return the next frame, which must have ``type == kind``."""
    frame = await receive(socket, wait, presence=kind.startswith("presence."))
    assert frame["type"] == kind, frame
    return frame


async def expect_close(socket: WebsocketCommunicator, code: int, wait: float = TIMEOUT) -> None:
    """The next non-presence output must be a close with ``code``; then finish the application."""
    output = await next_output(socket, wait)
    assert output["type"] == "websocket.close", output
    assert output.get("code") == code, output
    await socket.disconnect()


async def expect_rejected(socket: WebsocketCommunicator, code: int) -> None:
    """The handshake is accepted and closed at once with ``code``, sending nothing."""
    connected, _ = await socket.connect(timeout=TIMEOUT)
    assert connected
    await expect_close(socket, code)


async def expect_silence(socket: WebsocketCommunicator, seconds: float = 0.3) -> None:
    """Nothing but presence frames arrives within ``seconds``."""
    deadline = time.monotonic() + seconds
    while (left := deadline - time.monotonic()) > 0:
        if await socket.receive_nothing(timeout=left, interval=0.02):
            return
        output = await socket.receive_output(1)
        assert _is_presence(output), output


async def close(*sockets: WebsocketCommunicator) -> None:
    """Disconnect sockets from the client side."""
    await asyncio.gather(*(socket.disconnect() for socket in sockets))


def create_frame(
    parent: Node | uuid.UUID | str,
    text: str = "",
    *,
    client_id: str,
    client_seq: int,
    node_id: str | None = None,
) -> dict[str, Any]:
    """An ``op.submit`` frame of ``node.create``."""
    parent_id = str(getattr(parent, "pk", parent))
    return {
        "type": "op.submit",
        "client_id": client_id,
        "client_seq": client_seq,
        "kind": "node.create",
        "payload": {
            "node_id": node_id or new_id(),
            "parent_id": parent_id,
            "after_id": None,
            "text": text,
            "style": {},
        },
    }


async def send(socket: WebsocketCommunicator, frame: dict[str, Any] | str) -> None:
    """Send one text frame (JSON-encoded unless already a string)."""
    await socket.send_to(text_data=frame if isinstance(frame, str) else json.dumps(frame))
