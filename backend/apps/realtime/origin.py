"""Strict Origin allowlist for WebSocket handshakes (specification 4.6).

Runs before anything else: before routing, before the ticket is looked at.
A handshake whose single ``Origin`` header is not exactly one of
``LATTICE_ALLOWED_ORIGINS`` (scheme, host and port; case-insensitive) is
refused before it is accepted, which the server answers with HTTP 403.
Missing, repeated and ``null`` origins are refused too.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from django.conf import settings

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Mapping

    Scope = dict[str, Any]
    Receive = Callable[[], Awaitable[Mapping[str, Any]]]
    Send = Callable[[Mapping[str, Any]], Awaitable[None]]
    ASGIApp = Callable[[Scope, Receive, Send], Awaitable[None]]

__all__ = ["OriginAllowlistMiddleware", "origin_allowed"]


def origin_allowed(scope: Scope) -> bool:
    """Return whether the handshake carries exactly one allowed ``Origin``."""
    origins = [value for name, value in scope.get("headers", ()) if name.lower() == b"origin"]
    if len(origins) != 1:
        return False
    try:
        origin = origins[0].decode("ascii").lower()
    except UnicodeDecodeError:
        return False
    allowed = {item.lower() for item in settings.LATTICE_ALLOWED_ORIGINS}
    return origin in allowed


class OriginAllowlistMiddleware:
    """Refuse WebSocket handshakes from origins outside the allowlist."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Pass allowed handshakes (and non-WebSocket scopes) through."""
        if scope["type"] == "websocket" and not origin_allowed(scope):
            await receive()  # websocket.connect
            await send({"type": "websocket.close", "code": 1008})
            return
        await self.app(scope, receive, send)
