"""WebSocket routes: ``ws/maps/{map_id}/`` behind the Origin allowlist."""

from __future__ import annotations

from channels.generic.websocket import AsyncWebsocketConsumer
from channels.routing import URLRouter
from django.urls import path, re_path

from apps.realtime.consumers import MapConsumer
from apps.realtime.origin import OriginAllowlistMiddleware

__all__ = ["UnknownPathConsumer", "build_websocket_application", "websocket_urlpatterns"]


class UnknownPathConsumer(AsyncWebsocketConsumer):  # type: ignore[misc]  # channels is untyped
    """Refuse a handshake for a path without a consumer (HTTP 403)."""

    async def connect(self) -> None:
        """Close before accepting."""
        await self.close(code=1008)


websocket_urlpatterns = [
    path("ws/maps/<str:map_id>/", MapConsumer.as_asgi()),
    re_path(r"", UnknownPathConsumer.as_asgi()),
]


def build_websocket_application() -> OriginAllowlistMiddleware:
    """Return the ASGI application for ``websocket`` scopes."""
    return OriginAllowlistMiddleware(URLRouter(websocket_urlpatterns))
