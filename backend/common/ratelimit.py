"""Atomic token buckets in Redis, shared by the REST throttles and the WebSocket consumer.

A bucket holds up to ``burst`` tokens and refills continuously at ``rate``
tokens per second. One admission takes ``cost`` tokens from *every* bucket it
names, or from none: the check and the deduction for all buckets run in one
Lua script on the Redis server, so concurrent callers in any process can never
overdraw a bucket, and an operation rejected by its connection bucket does not
spend tokens of its user bucket (or the other way round).

Buckets in use (specification 4.6, defaults overridable in settings):

* operations, per user — every REST submission, undo or redo and every WS
  ``op.submit`` of that user draws from the same bucket
  (:func:`user_operations_key`);
* operations, per connection — a WS ``op.submit`` also draws from the bucket
  of its socket (:func:`connection_operations_key`);
* presence updates, per connection (:func:`connection_presence_key`).

Use :func:`operation_buckets` and :func:`presence_bucket` to build the bucket
lists, and :func:`get_limiter` for the process-wide limiter, which offers a
blocking :meth:`TokenBucketLimiter.take` for sync code and an awaitable
:meth:`TokenBucketLimiter.atake` for async code.

When Redis cannot be reached the limiter fails closed: it raises
:class:`RateLimitUnavailable` instead of admitting work it cannot count
(ADR 0004). REST answers 503 ``SERVICE_UNAVAILABLE``; the consumer decides how
to reject the frame.
"""

from __future__ import annotations

import asyncio
import math
import weakref
from dataclasses import dataclass
from functools import cache
from typing import TYPE_CHECKING, Final, cast

import redis
import redis.asyncio as aioredis
from django.conf import settings
from redis.asyncio.retry import Retry as AsyncRetry
from redis.backoff import NoBackoff
from redis.retry import Retry

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from redis.commands.core import AsyncScript, Script

__all__ = [
    "KEY_PREFIX",
    "Bucket",
    "BucketRate",
    "Decision",
    "RateLimitUnavailable",
    "TokenBucketLimiter",
    "connection_operations_key",
    "connection_presence_key",
    "get_limiter",
    "operation_buckets",
    "operation_rate",
    "presence_bucket",
    "presence_rate",
    "user_operations_key",
]

KEY_PREFIX: Final = "lattice:bucket:"
REDIS_TIMEOUT_SECONDS: Final = 2.0
# Connections per event loop for asyncio callers.
ASYNC_POOL_SIZE: Final = 20
# One immediate reconnect covers a dropped pooled connection (for example
# after a Redis restart) without stacking timeouts on a request.
REDIS_RETRIES: Final = 1

DEFAULT_OPERATIONS_PER_SECOND: Final = 20.0
DEFAULT_OPERATIONS_BURST: Final = 50
DEFAULT_PRESENCE_PER_SECOND: Final = 10.0
DEFAULT_PRESENCE_BURST: Final = 10

# KEYS: one hash per bucket with fields t (tokens) and ts (last update, ms).
# ARGV[1]: current time in ms, or '' for the Redis server clock (TIME), so
# every worker shares one time base; ARGV[2]: cost; then per bucket its rate
# (tokens per second) and burst. Returns {1, 0} when every bucket held `cost`
# tokens (all are charged), else {0, wait_ms} and nothing is charged; wait_ms
# is the time until the emptiest bucket holds `cost` tokens again.
_TAKE: Final = """
local now
if ARGV[1] == '' then
  local clock = redis.call('TIME')
  now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
else
  now = tonumber(ARGV[1])
end
local cost = tonumber(ARGV[2])
local levels, stamps = {}, {}
local wait = 0
for i, key in ipairs(KEYS) do
  local rate = tonumber(ARGV[1 + 2 * i])
  local burst = tonumber(ARGV[2 + 2 * i])
  local state = redis.call('HMGET', key, 't', 'ts')
  local level, stamp = tonumber(state[1]), tonumber(state[2])
  if level == nil or stamp == nil then
    level, stamp = burst, now
  elseif now > stamp then
    level = math.min(burst, level + (now - stamp) * rate / 1000)
    stamp = now
  end
  levels[i], stamps[i] = level, stamp
  if level < cost then
    local need = math.ceil((cost - level) * 1000 / rate)
    if need > wait then wait = need end
  end
end
if wait > 0 then
  return {0, wait}
end
for i, key in ipairs(KEYS) do
  local rate = tonumber(ARGV[1 + 2 * i])
  local burst = tonumber(ARGV[2 + 2 * i])
  redis.call('HSET', key, 't', string.format('%.6f', levels[i] - cost),
             'ts', string.format('%d', stamps[i]))
  -- A bucket left alone refills completely; the key is then redundant.
  redis.call('PEXPIRE', key, math.ceil(burst * 1000 / rate) + 1000)
end
return {1, 0}
"""


class RateLimitUnavailable(Exception):
    """Redis could not be reached, so the limit cannot be enforced (fail closed)."""


@dataclass(frozen=True, slots=True)
class BucketRate:
    """Refill rate in tokens per second and capacity (``burst``) of a bucket."""

    per_second: float
    burst: int

    def __post_init__(self) -> None:
        if not (math.isfinite(self.per_second) and self.per_second > 0):
            msg = f"Bucket rate must be a positive number, got {self.per_second!r}"
            raise ValueError(msg)
        if self.burst < 1:
            msg = f"Bucket burst must be at least 1, got {self.burst!r}"
            raise ValueError(msg)


@dataclass(frozen=True, slots=True)
class Bucket:
    """One named bucket: its Redis key (without prefix) and its rate."""

    key: str
    rate: BucketRate


@dataclass(frozen=True, slots=True)
class Decision:
    """Outcome of one admission.

    ``retry_after`` is 0 when admitted, otherwise the seconds until the
    admission would succeed if nothing else drew from the buckets meanwhile.
    """

    allowed: bool
    retry_after: float


def operation_rate() -> BucketRate:
    """Rate of the operation buckets (settings, default 20/s with burst 50)."""
    return BucketRate(
        per_second=float(
            getattr(
                settings, "LATTICE_RATE_LIMIT_OPERATIONS_PER_SECOND", DEFAULT_OPERATIONS_PER_SECOND
            )
        ),
        burst=int(
            getattr(settings, "LATTICE_RATE_LIMIT_OPERATIONS_BURST", DEFAULT_OPERATIONS_BURST)
        ),
    )


def presence_rate() -> BucketRate:
    """Rate of the presence bucket (settings, default 10/s with burst 10)."""
    return BucketRate(
        per_second=float(
            getattr(settings, "LATTICE_RATE_LIMIT_PRESENCE_PER_SECOND", DEFAULT_PRESENCE_PER_SECOND)
        ),
        burst=int(getattr(settings, "LATTICE_RATE_LIMIT_PRESENCE_BURST", DEFAULT_PRESENCE_BURST)),
    )


def user_operations_key(user_id: object) -> str:
    """Key of the operation bucket of a user, shared by REST and WS."""
    return f"ops:user:{user_id}"


def connection_operations_key(connection_id: str) -> str:
    """Key of the operation bucket of one WebSocket connection."""
    return f"ops:conn:{connection_id}"


def connection_presence_key(connection_id: str) -> str:
    """Key of the presence-update bucket of one WebSocket connection."""
    return f"presence:conn:{connection_id}"


def operation_buckets(user_id: object, connection_id: str | None = None) -> tuple[Bucket, ...]:
    """Buckets one operation draws from: the user's, plus the connection's over WS."""
    rate = operation_rate()
    buckets = [Bucket(user_operations_key(user_id), rate)]
    if connection_id is not None:
        buckets.append(Bucket(connection_operations_key(connection_id), rate))
    return tuple(buckets)


def presence_bucket(connection_id: str) -> Bucket:
    """Bucket one presence update of a connection draws from."""
    return Bucket(connection_presence_key(connection_id), presence_rate())


class TokenBucketLimiter:
    """Admits work against one or more token buckets atomically.

    ``url`` defaults to ``settings.REDIS_URL``. ``clock`` returns the current
    time in milliseconds; it defaults to the Redis server clock and exists so
    tests can control time. One instance serves sync and async callers: the
    blocking client is shared by threads, and each event loop gets its own
    asyncio client (asyncio connections cannot cross loops).
    """

    def __init__(self, url: str | None = None, *, clock: Callable[[], int] | None = None) -> None:
        self._url = url
        self._clock = clock
        self._sync: Script | None = None
        self._async: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, AsyncScript] = (
            weakref.WeakKeyDictionary()
        )

    def take(self, *buckets: Bucket, cost: int = 1) -> Decision:
        """Take ``cost`` tokens from every bucket or from none (blocking call).

        Raises :class:`RateLimitUnavailable` when Redis cannot be reached.
        """
        keys, args = self._arguments(buckets, cost)
        script = self._sync_script()
        try:
            reply = script(keys=keys, args=args)
        except redis.RedisError as error:
            raise RateLimitUnavailable from error
        return _decision(reply)

    async def atake(self, *buckets: Bucket, cost: int = 1) -> Decision:
        """Take ``cost`` tokens from every bucket or from none (awaitable).

        Raises :class:`RateLimitUnavailable` when Redis cannot be reached.
        """
        keys, args = self._arguments(buckets, cost)
        script = self._async_script()
        try:
            reply = await script(keys=keys, args=args)
        except redis.RedisError as error:
            raise RateLimitUnavailable from error
        return _decision(reply)

    def close(self) -> None:
        """Close the blocking client's connections."""
        if self._sync is not None:
            self._sync.registered_client.close()
            self._sync = None

    async def aclose(self) -> None:
        """Close the asyncio client of the running event loop."""
        script = self._async.pop(asyncio.get_running_loop(), None)
        if script is not None:
            await script.registered_client.aclose()

    def _arguments(
        self, buckets: Sequence[Bucket], cost: int
    ) -> tuple[list[str], list[str | int | float]]:
        if not buckets:
            msg = "At least one bucket is required"
            raise ValueError(msg)
        if cost < 1 or any(cost > bucket.rate.burst for bucket in buckets):
            msg = f"Cost {cost} must be between 1 and the smallest burst"
            raise ValueError(msg)
        now = "" if self._clock is None else str(int(self._clock()))
        args: list[str | int | float] = [now, cost]
        for bucket in buckets:
            args.extend((repr(bucket.rate.per_second), bucket.rate.burst))
        return [KEY_PREFIX + bucket.key for bucket in buckets], args

    def _sync_script(self) -> Script:
        if self._sync is None:
            client = redis.Redis.from_url(
                self._url or settings.REDIS_URL,
                socket_connect_timeout=REDIS_TIMEOUT_SECONDS,
                socket_timeout=REDIS_TIMEOUT_SECONDS,
                retry=Retry(NoBackoff(), retries=REDIS_RETRIES),
            )
            self._sync = client.register_script(_TAKE)
        return self._sync

    def _async_script(self) -> AsyncScript:
        loop = asyncio.get_running_loop()
        script = self._async.get(loop)
        if script is None:
            # Coroutines beyond the pool size wait for a connection (up to the
            # timeout) instead of failing, so bursts of frames do not error.
            pool = aioredis.BlockingConnectionPool.from_url(
                self._url or settings.REDIS_URL,
                max_connections=ASYNC_POOL_SIZE,
                timeout=REDIS_TIMEOUT_SECONDS,
                socket_connect_timeout=REDIS_TIMEOUT_SECONDS,
                socket_timeout=REDIS_TIMEOUT_SECONDS,
                retry=AsyncRetry(NoBackoff(), retries=REDIS_RETRIES),
            )
            script = aioredis.Redis.from_pool(pool).register_script(_TAKE)
            self._async[loop] = script
        return script


def _decision(reply: object) -> Decision:
    allowed, wait_ms = cast("list[int]", reply)
    return Decision(allowed=bool(allowed), retry_after=0.0 if allowed else int(wait_ms) / 1000)


@cache
def get_limiter() -> TokenBucketLimiter:
    """Return the process-wide limiter on ``settings.REDIS_URL`` and the Redis clock."""
    return TokenBucketLimiter()
