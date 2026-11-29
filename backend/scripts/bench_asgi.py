"""Measurement-only ASGI wrapper around ``config.asgi.application`` for the benchmark.

``scripts/bench_operations.py`` serves the real application with uvicorn
through this wrapper so that it can report server-side timings without any
change to the application itself::

    uvicorn --factory scripts.bench_asgi:create_application ...

The wrapper only observes ASGI events; it never changes them:

* HTTP: for requests carrying an ``X-Request-ID`` that starts with
  ``bench-``, the time from the moment the application is called with the
  request until it hands over the last body chunk of the response.
* WebSocket: for every inbound ``op.submit`` frame, the time from the moment
  the application receives the frame until it sends the matching ``op.ack`` or
  ``op.reject`` (matched by ``client_id`` and ``client_seq``), and the time
  until the matching ``op.broadcast`` (matched by ``seq``) is sent on each
  other socket of the same process (the broadcast may leave before the ack).

Timings are kept in memory and served once, as JSON, at
``GET /__bench__/timings`` when the request carries the
``X-Bench-Token`` header equal to ``BENCH_TIMINGS_TOKEN`` from the server
environment; without that variable the path is not intercepted. The clock is
``time.perf_counter`` of the server process (one process, one clock).
"""

from __future__ import annotations

import hmac
import json
import os
import time
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Final

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, MutableMapping

    Scope = MutableMapping[str, Any]
    Message = MutableMapping[str, Any]
    Receive = Callable[[], Awaitable[Message]]
    Send = Callable[[Message], Awaitable[None]]
    ASGIApp = Callable[[Scope, Receive, Send], Awaitable[None]]

__all__ = [
    "REQUEST_ID_PREFIX",
    "TIMINGS_PATH",
    "TOKEN_ENV",
    "TOKEN_HEADER",
    "TimingMiddleware",
    "TimingStore",
    "create_application",
]

TIMINGS_PATH: Final = "/__bench__/timings"
TOKEN_ENV: Final = "BENCH_TIMINGS_TOKEN"  # noqa: S105 - a variable name
TOKEN_HEADER: Final = b"x-bench-token"
REQUEST_ID_PREFIX: Final = "bench-"
_REQUEST_ID_HEADER: Final = b"x-request-id"


@dataclass
class TimingStore:
    """Raw server-side timings, collected by :class:`TimingMiddleware`."""

    # request id -> duration in ms
    http: dict[str, float] = field(default_factory=dict)
    # "client_id:client_seq" -> submit received -> ack or reject sent, in ms
    ack: dict[str, float] = field(default_factory=dict)
    # seq -> (socket number, perf_counter) of the op.submit that produced it
    submitted: dict[int, tuple[int, float]] = field(default_factory=dict)
    # seq -> (socket number, perf_counter) of every op.broadcast sent for it
    broadcast_sent: dict[int, list[tuple[int, float]]] = field(default_factory=dict)

    def broadcast_ms(self) -> dict[int, list[float]]:
        """Return, per seq, submit received -> op.broadcast sent on every *other* socket."""
        durations: dict[int, list[float]] = {}
        for seq, (socket, received) in self.submitted.items():
            durations[seq] = [
                (sent - received) * 1000
                for other, sent in self.broadcast_sent.get(seq, ())
                if other != socket
            ]
        return durations

    def export(self) -> dict[str, Any]:
        """Return the timings as a JSON-ready document and forget them."""
        document = {
            "clock": "perf_counter of the server process",
            "http_ms": self.http,
            "ack_ms": self.ack,
            "broadcast_ms": {str(seq): values for seq, values in self.broadcast_ms().items()},
        }
        self.http, self.ack, self.submitted, self.broadcast_sent = {}, {}, {}, {}
        return document


def _header(scope: Scope, name: bytes) -> str | None:
    for key, value in scope.get("headers", ()):
        if key.lower() == name:
            return bytes(value).decode("latin-1")
    return None


def _frame(text: object) -> dict[str, Any] | None:
    if not isinstance(text, str):
        return None
    try:
        message = json.loads(text)
    except ValueError:
        return None
    return message if isinstance(message, dict) else None


class TimingMiddleware:
    """Observe HTTP and WebSocket events of ``app`` and record their timings."""

    def __init__(
        self, app: ASGIApp, *, token: str | None, store: TimingStore | None = None
    ) -> None:
        self.app = app
        self.token = token
        self.store = store if store is not None else TimingStore()
        self._sockets = 0

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Dispatch one ASGI connection."""
        if scope["type"] == "http":
            if self.token is not None and scope.get("path") == TIMINGS_PATH:
                await self._serve_timings(scope, send)
                return
            await self._http(scope, receive, send)
        elif scope["type"] == "websocket":
            await self._websocket(scope, receive, send)
        else:
            await self.app(scope, receive, send)

    async def _serve_timings(self, scope: Scope, send: Send) -> None:
        offered = _header(scope, TOKEN_HEADER) or ""
        allowed = self.token is not None and hmac.compare_digest(offered, self.token)
        status, body = (200, json.dumps(self.store.export()).encode()) if allowed else (403, b"")
        await send(
            {
                "type": "http.response.start",
                "status": status,
                "headers": [(b"content-type", b"application/json")],
            }
        )
        await send({"type": "http.response.body", "body": body})

    async def _http(self, scope: Scope, receive: Receive, send: Send) -> None:
        request_id = _header(scope, _REQUEST_ID_HEADER)
        if request_id is None or not request_id.startswith(REQUEST_ID_PREFIX):
            await self.app(scope, receive, send)
            return
        started = time.perf_counter()

        async def timed_send(message: Message) -> None:
            if message["type"] == "http.response.body" and not message.get("more_body", False):
                self.store.http[request_id] = (time.perf_counter() - started) * 1000
            await send(message)

        await self.app(scope, receive, timed_send)

    async def _websocket(self, scope: Scope, receive: Receive, send: Send) -> None:
        self._sockets += 1
        socket = self._sockets
        pending: dict[str, float] = {}

        async def timed_receive() -> Message:
            message = await receive()
            received = time.perf_counter()
            if message["type"] == "websocket.receive":
                frame = _frame(message.get("text"))
                if frame is not None and frame.get("type") == "op.submit":
                    pending[f"{frame.get('client_id')}:{frame.get('client_seq')}"] = received
            return message

        async def timed_send(message: Message) -> None:
            sent = time.perf_counter()
            if message["type"] == "websocket.send":
                frame = _frame(message.get("text"))
                if frame is not None:
                    self._record_sent(socket, pending, frame, sent)
            await send(message)

        await self.app(scope, timed_receive, timed_send)

    def _record_sent(
        self, socket: int, pending: dict[str, float], frame: dict[str, Any], sent: float
    ) -> None:
        kind, seq = frame.get("type"), frame.get("seq")
        if kind in {"op.ack", "op.reject"}:
            key = f"{frame.get('client_id')}:{frame.get('client_seq')}"
            received = pending.pop(key, None)
            if received is None:
                return
            self.store.ack[key] = (sent - received) * 1000
            if kind == "op.ack" and isinstance(seq, int):
                self.store.submitted[seq] = (socket, received)
        elif kind == "op.broadcast" and isinstance(seq, int):
            self.store.broadcast_sent.setdefault(seq, []).append((socket, sent))


def create_application() -> TimingMiddleware:
    """Build the wrapped application (``uvicorn --factory``)."""
    from config.asgi import application  # noqa: PLC0415 - sets up Django when uvicorn asks

    return TimingMiddleware(application, token=os.environ.get(TOKEN_ENV) or None)
