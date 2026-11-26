"""ASGI middleware that caps request bodies before Django reads them.

Django's ASGI handler spools the whole body to a temporary file before the
view runs, and DRF's JSON parser reads that stream without Django's
``DATA_UPLOAD_MAX_MEMORY_SIZE`` check, so the cap has to sit in front of
Django. A declared ``Content-Length`` above the cap is refused without reading
anything; streamed (or under-declared) bodies are counted chunk by chunk and
cut off as soon as they exceed it. Either way the client gets a 413 Problem
Details response and the application sees a disconnect.
"""

from __future__ import annotations

import json
from http import HTTPStatus
from typing import TYPE_CHECKING, Any

from common.exceptions import PROBLEM_CONTENT_TYPE, Reason, problem_body
from common.security import baseline_headers

# Longest Content-Length accepted as written (int64 fits in 19 digits).
MAX_CONTENT_LENGTH_DIGITS = 19

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Mapping

    Scope = dict[str, Any]
    Message = Mapping[str, Any]
    Receive = Callable[[], Awaitable[Message]]
    Send = Callable[[Message], Awaitable[None]]
    ASGIApp = Callable[[Scope, Receive, Send], Awaitable[None]]


async def _send_problem(send: Send, scope: Scope, status: HTTPStatus, detail: str) -> None:
    too_large = status == HTTPStatus.REQUEST_ENTITY_TOO_LARGE
    reason = Reason.LIMIT_EXCEEDED if too_large else Reason.MALFORMED_REQUEST
    body = json.dumps(
        problem_body(status=status, reason=reason, detail=detail, instance=scope.get("path"))
    ).encode()
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": [
                (b"content-type", PROBLEM_CONTENT_TYPE.encode()),
                (b"content-length", str(len(body)).encode()),
                (b"connection", b"close"),
                *((name.encode(), value.encode()) for name, value in baseline_headers()),
            ],
        }
    )
    await send({"type": "http.response.body", "body": body})


class BodySizeLimitMiddleware:
    """Reject HTTP requests whose body exceeds ``max_body_bytes``."""

    def __init__(self, app: ASGIApp, *, max_body_bytes: int) -> None:
        self.app = app
        self.max_body_bytes = max_body_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Apply the cap to ``http`` scopes; pass every other scope through."""
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        refusal = self._check_declared_length(scope)
        if refusal is HTTPStatus.BAD_REQUEST:
            await _send_problem(send, scope, refusal, "Invalid Content-Length header.")
            return
        if refusal is HTTPStatus.REQUEST_ENTITY_TOO_LARGE:
            await self._too_large(send, scope)
            return

        received = 0
        rejected = False

        async def limited_receive() -> Message:
            nonlocal received, rejected
            if rejected:
                return {"type": "http.disconnect"}
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > self.max_body_bytes:
                    rejected = True
                    await self._too_large(send, scope)
                    return {"type": "http.disconnect"}
            return message

        async def guarded_send(message: Message) -> None:
            if not rejected:
                await send(message)

        await self.app(scope, limited_receive, guarded_send)

    def _check_declared_length(self, scope: Scope) -> HTTPStatus | None:
        """Judge the ``Content-Length`` header alone, before any body is read."""
        declared = next(
            (
                value
                for name, value in scope.get("headers", ())
                if name.lower() == b"content-length"
            ),
            None,
        )
        if declared is None:
            return None
        if not declared.isdigit():
            return HTTPStatus.BAD_REQUEST
        significant = declared.lstrip(b"0") or b"0"
        # Compare by length first: int() refuses very long digit strings, and a
        # number with more digits than the cap is larger than the cap.
        if len(significant) > len(str(self.max_body_bytes)):
            return HTTPStatus.REQUEST_ENTITY_TOO_LARGE
        if len(declared) > MAX_CONTENT_LENGTH_DIGITS:
            # Zero padding no downstream parser would accept.
            return HTTPStatus.BAD_REQUEST
        if int(significant) > self.max_body_bytes:
            return HTTPStatus.REQUEST_ENTITY_TOO_LARGE
        return None

    async def _too_large(self, send: Send, scope: Scope) -> None:
        await _send_problem(
            send,
            scope,
            HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
            f"The request body exceeds {self.max_body_bytes} bytes.",
        )
