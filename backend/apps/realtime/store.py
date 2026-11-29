"""The Redis connection of the realtime app (tickets and the per-user socket count).

Short timeouts keep a dead Redis from blocking a handshake; every caller turns
``redis.RedisError`` into :class:`RealtimeUnavailable` (fail closed: without
Redis neither the one-time property of tickets nor the socket limit can be
enforced).
"""

from __future__ import annotations

from functools import cache
from typing import Final

import redis
from django.conf import settings

from apps.accounts.throttles import KEY_PREFIX, REDIS_TIMEOUT_SECONDS
from common.exceptions import DomainServiceUnavailable

__all__ = ["PREFIX", "RealtimeUnavailable", "client", "realtime_settings"]

#: Namespace of every realtime key.
PREFIX: Final = f"{KEY_PREFIX}realtime:"


class RealtimeUnavailable(DomainServiceUnavailable):
    """Redis could not be reached; realtime admission fails closed (503 / 1013)."""


@cache
def client() -> redis.Redis:
    """Return the shared client (one connection pool per process)."""
    return redis.Redis.from_url(
        settings.REDIS_URL,
        socket_connect_timeout=REDIS_TIMEOUT_SECONDS,
        socket_timeout=REDIS_TIMEOUT_SECONDS,
    )


def realtime_settings() -> dict[str, int]:
    """Return ``LATTICE_REALTIME`` (read on use, so tests may override it)."""
    configured: dict[str, int] = settings.LATTICE_REALTIME
    return configured
