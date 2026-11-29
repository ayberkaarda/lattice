"""The per-user bound on open sockets (``MAX_SOCKETS_PER_USER``, 10), held in Redis.

Every open connection holds a lease in one sorted set per user (member: the
connection's channel name, score: expiry in Redis server time). Admission
trims expired leases, counts and adds in one Lua script, so parallel
handshakes cannot all take the last slot. A connection refreshes its lease at
every revalidation with the same script (a lost lease is re-taken only within
the limit, otherwise the socket closes with 4429) and releases it when it
closes; the lease of a crashed worker expires after ``SOCKET_LEASE_SECONDS``.
"""

from __future__ import annotations

from functools import cache
from typing import TYPE_CHECKING, Final, cast

import redis

from apps.realtime.store import PREFIX, RealtimeUnavailable, client, realtime_settings

if TYPE_CHECKING:
    import uuid

__all__ = ["acquire", "lease_ms", "local_lease_seconds", "refresh", "release", "sockets_key"]

_NOW: Final = """
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
"""

# KEYS[1] lease set; ARGV: limit, lease (ms), member. Returns 1 when admitted.
_ACQUIRE: Final = (
    _NOW
    + """
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZSCORE', KEYS[1], ARGV[3]) or redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[1]) then
  redis.call('ZADD', KEYS[1], now + tonumber(ARGV[2]), ARGV[3])
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
return 0
"""
)


@cache
def _script(source: str) -> redis.commands.core.Script:
    return client().register_script(source)


def sockets_key(user_id: uuid.UUID) -> str:
    """Redis key of a user's lease set."""
    return f"{PREFIX}sockets:{user_id}"


def lease_ms() -> int:
    """Return the lease in whole milliseconds (fractional seconds kept, at least 1 ms)."""
    return max(1, round(float(realtime_settings()["SOCKET_LEASE_SECONDS"]) * 1000))


def local_lease_seconds() -> float:
    """Return how long a socket may count its lease as held, from before the call.

    The script floors the server clock to milliseconds and adds :func:`lease_ms`,
    so the lease can end up to 1 ms less than ``lease_ms()`` after the script
    ran; one millisecond is taken off for that.
    """
    return (lease_ms() - 1) / 1000


def acquire(user_id: uuid.UUID, connection: str) -> bool:
    """Take a slot for ``connection``; ``False`` when the user is at the limit."""
    limit = int(realtime_settings()["MAX_SOCKETS_PER_USER"])
    try:
        admitted = _script(_ACQUIRE)(
            keys=[sockets_key(user_id)], args=[limit, lease_ms(), connection]
        )
    except redis.RedisError:
        raise RealtimeUnavailable from None
    return cast("int", admitted) == 1


def refresh(user_id: uuid.UUID, connection: str) -> bool:
    """Extend the lease of an open connection; ``False`` when it cannot keep a slot.

    A valid lease is extended. A lease that was lost (expired, or Redis lost
    the set) is taken again only while the user is below the limit, in the
    same atomic script as admission, so sockets that lost their lease can
    never push the user above ``MAX_SOCKETS_PER_USER``.
    """
    return acquire(user_id, connection)


def release(user_id: uuid.UUID, connection: str) -> None:
    """Give the slot back; a failure only means the lease expires on its own."""
    try:
        client().zrem(sockets_key(user_id), connection)
    except redis.RedisError:
        raise RealtimeUnavailable from None
