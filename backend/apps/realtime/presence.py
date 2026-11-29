"""Presence of WebSocket connections per map, stored in Redis (specification 4.6).

Each map has one hash ``presence:{map_id}`` with one field per connection id
and a per-field expiry (``HSETEX`` / ``HPEXPIRE``, Redis 8). A connection
joins with its user and presence state, refreshes the expiry on every
presence update and ping, and leaves when it closes. A connection that dies
without leaving simply expires; the hash disappears with its last field, so
there is no sweeper. Several tabs of one user are separate connections and
therefore separate entries.

Cursors are broadcast to the map group but never stored: a ``cursor`` key in
the state passed to :meth:`PresenceStore.join` is dropped.

Every method exists as a blocking call and as a coroutine (``a`` prefix) on
the same :class:`PresenceStore`; :func:`get_presence_store` returns the
process-wide instance. Redis failures raise :class:`PresenceUnavailable`.
"""

from __future__ import annotations

import asyncio
import json
import weakref
from dataclasses import dataclass, field
from functools import cache
from typing import TYPE_CHECKING, Final

import redis
import redis.asyncio as aioredis
from django.conf import settings
from redis.asyncio.retry import Retry as AsyncRetry
from redis.backoff import NoBackoff
from redis.retry import Retry

if TYPE_CHECKING:
    from collections.abc import Mapping

__all__ = [
    "PresenceEntry",
    "PresenceStore",
    "PresenceUnavailable",
    "get_presence_store",
    "presence_key",
]

DEFAULT_TTL_SECONDS: Final = 30.0
REDIS_TIMEOUT_SECONDS: Final = 2.0
REDIS_RETRIES: Final = 1
# Connections per event loop for asyncio callers.
ASYNC_POOL_SIZE: Final = 20
# Transient state that is broadcast but never stored.
UNSTORED_STATE_KEYS: Final = frozenset({"cursor"})


class PresenceUnavailable(Exception):
    """Redis could not be reached for a presence read or write."""


@dataclass(frozen=True, slots=True)
class PresenceEntry:
    """One live connection on a map."""

    connection_id: str
    user_id: str
    state: dict[str, object] = field(default_factory=dict)


def presence_key(map_id: object) -> str:
    """Redis key of the presence hash of a map."""
    return f"presence:{map_id}"


def _encode(user_id: object, state: Mapping[str, object] | None) -> str:
    stored = {key: value for key, value in (state or {}).items() if key not in UNSTORED_STATE_KEYS}
    return json.dumps({"user_id": str(user_id), "state": stored}, separators=(",", ":"))


def _decode(entries: Mapping[bytes | str, bytes | str]) -> list[PresenceEntry]:
    result = []
    for key, raw in sorted(entries.items()):
        connection_id = key if isinstance(key, str) else key.decode()
        try:
            value = json.loads(raw)
            entry = PresenceEntry(connection_id, str(value["user_id"]), dict(value["state"]))
        except ValueError, KeyError, TypeError:
            continue  # Not written by this module; never trust it.
        result.append(entry)
    return result


class PresenceStore:
    """Join, refresh, leave and list the connections present on a map.

    ``url`` defaults to ``settings.REDIS_URL``; ``ttl_seconds`` defaults to
    ``settings.LATTICE_PRESENCE_TTL_SECONDS`` (30). Each event loop gets its
    own asyncio client.
    """

    def __init__(self, url: str | None = None, *, ttl_seconds: float | None = None) -> None:
        self._url = url
        self._ttl_seconds = ttl_seconds
        self._sync: redis.Redis | None = None
        self._async: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, aioredis.Redis] = (
            weakref.WeakKeyDictionary()
        )

    @property
    def ttl_ms(self) -> int:
        """Lifetime of an entry after its last join or refresh, in milliseconds."""
        seconds = self._ttl_seconds
        if seconds is None:
            seconds = float(getattr(settings, "LATTICE_PRESENCE_TTL_SECONDS", DEFAULT_TTL_SECONDS))
        return max(1, round(seconds * 1000))

    # ------------------------------------------------------------ blocking

    def join(
        self,
        map_id: object,
        connection_id: str,
        *,
        user_id: object,
        state: Mapping[str, object] | None = None,
    ) -> None:
        """Store (or replace) the entry of a connection and restart its expiry."""
        try:
            self._client().hsetex(
                presence_key(map_id),
                mapping={connection_id: _encode(user_id, state)},
                px=self.ttl_ms,
            )
        except redis.RedisError as error:
            raise PresenceUnavailable from error

    def refresh(self, map_id: object, connection_id: str) -> bool:
        """Restart the expiry of an entry; ``False`` when it is gone (join again)."""
        try:
            result = self._client().hpexpire(presence_key(map_id), self.ttl_ms, connection_id)
        except redis.RedisError as error:
            raise PresenceUnavailable from error
        return result == [1]

    def leave(self, map_id: object, connection_id: str) -> None:
        """Remove the entry of a connection (no error when already expired)."""
        try:
            self._client().hdel(presence_key(map_id), connection_id)
        except redis.RedisError as error:
            raise PresenceUnavailable from error

    def snapshot(self, map_id: object) -> list[PresenceEntry]:
        """Return the live entries of a map, ordered by connection id."""
        try:
            entries = self._client().hgetall(presence_key(map_id))
        except redis.RedisError as error:
            raise PresenceUnavailable from error
        return _decode(entries)

    def close(self) -> None:
        """Close the blocking client's connections."""
        if self._sync is not None:
            self._sync.close()
            self._sync = None

    # ------------------------------------------------------------ asyncio

    async def ajoin(
        self,
        map_id: object,
        connection_id: str,
        *,
        user_id: object,
        state: Mapping[str, object] | None = None,
    ) -> None:
        """Store (or replace) the entry of a connection and restart its expiry."""
        try:
            await self._aclient().hsetex(
                presence_key(map_id),
                mapping={connection_id: _encode(user_id, state)},
                px=self.ttl_ms,
            )
        except redis.RedisError as error:
            raise PresenceUnavailable from error

    async def arefresh(self, map_id: object, connection_id: str) -> bool:
        """Restart the expiry of an entry; ``False`` when it is gone (join again)."""
        try:
            result = await self._aclient().hpexpire(
                presence_key(map_id), self.ttl_ms, connection_id
            )
        except redis.RedisError as error:
            raise PresenceUnavailable from error
        return result == [1]

    async def aleave(self, map_id: object, connection_id: str) -> None:
        """Remove the entry of a connection (no error when already expired)."""
        try:
            await self._aclient().hdel(presence_key(map_id), connection_id)
        except redis.RedisError as error:
            raise PresenceUnavailable from error

    async def asnapshot(self, map_id: object) -> list[PresenceEntry]:
        """Return the live entries of a map, ordered by connection id."""
        try:
            entries = await self._aclient().hgetall(presence_key(map_id))
        except redis.RedisError as error:
            raise PresenceUnavailable from error
        return _decode(entries)

    async def aclose(self) -> None:
        """Close the asyncio client of the running event loop."""
        client = self._async.pop(asyncio.get_running_loop(), None)
        if client is not None:
            await client.aclose()

    # ------------------------------------------------------------ clients

    def _client(self) -> redis.Redis:
        if self._sync is None:
            self._sync = redis.Redis.from_url(
                self._url or settings.REDIS_URL,
                decode_responses=True,
                socket_connect_timeout=REDIS_TIMEOUT_SECONDS,
                socket_timeout=REDIS_TIMEOUT_SECONDS,
                retry=Retry(NoBackoff(), retries=REDIS_RETRIES),
            )
        return self._sync

    def _aclient(self) -> aioredis.Redis:
        loop = asyncio.get_running_loop()
        client = self._async.get(loop)
        if client is None:
            # Coroutines beyond the pool size wait for a connection (up to the
            # timeout) instead of failing.
            pool = aioredis.BlockingConnectionPool.from_url(
                self._url or settings.REDIS_URL,
                max_connections=ASYNC_POOL_SIZE,
                timeout=REDIS_TIMEOUT_SECONDS,
                decode_responses=True,
                socket_connect_timeout=REDIS_TIMEOUT_SECONDS,
                socket_timeout=REDIS_TIMEOUT_SECONDS,
                retry=AsyncRetry(NoBackoff(), retries=REDIS_RETRIES),
            )
            client = aioredis.Redis.from_pool(pool)
            self._async[loop] = client
        return client


@cache
def get_presence_store() -> PresenceStore:
    """Return the process-wide presence store on ``settings.REDIS_URL``."""
    return PresenceStore()
