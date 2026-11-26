"""Per-user bound on exports in progress, held atomically in Redis.

An export holds a slot from before its snapshot is read until its response
has been sent or abandoned. Slots live in one sorted set per user (member: a
random token, score: expiry in Redis server time); acquisition trims expired
slots, counts and adds in one Lua script, so parallel requests cannot all
take the last slot. A slot that is never released (a crashed worker) expires
after ``LATTICE_EXPORT_SLOT_TTL_SECONDS``. Without Redis the bound cannot be
enforced, so exports fail closed with 503.
"""

from __future__ import annotations

import secrets
from functools import cache
from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import redis
import structlog
from django.conf import settings

from apps.accounts.throttles import KEY_PREFIX, REDIS_TIMEOUT_SECONDS
from common.exceptions import DomainError, DomainServiceUnavailable, Reason

if TYPE_CHECKING:
    from apps.accounts.models import User

logger = structlog.get_logger("lattice.exports")

# KEYS[1] slot set; ARGV: limit, ttl (ms), token. Returns 1 when a slot was taken.
_ACQUIRE = """
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[1]) then
  redis.call('ZADD', KEYS[1], now + tonumber(ARGV[2]), ARGV[3])
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
return 0
"""


class TooManyExports(DomainError):
    """The user already has the maximum number of exports in progress."""

    status_code = HTTPStatus.TOO_MANY_REQUESTS
    default_reason = Reason.RATE_LIMITED
    default_detail = "Too many exports are in progress. Try again when one has finished."


@cache
def _client() -> redis.Redis:
    return redis.Redis.from_url(
        settings.REDIS_URL,
        socket_connect_timeout=REDIS_TIMEOUT_SECONDS,
        socket_timeout=REDIS_TIMEOUT_SECONDS,
    )


@cache
def _acquire_script() -> redis.commands.core.Script:
    return _client().register_script(_ACQUIRE)


def _key(user: User) -> str:
    return f"{KEY_PREFIX}export_slots:user:{user.pk}"


class Slot:
    """One export in progress; :meth:`release` is idempotent."""

    def __init__(self, key: str, token: str) -> None:
        self._key = key
        self._token = token
        self._released = False

    def release(self) -> None:
        """Give the slot back (an error only shortens nothing: the slot expires)."""
        if self._released:
            return
        self._released = True
        try:
            _client().zrem(self._key, self._token)
        except redis.RedisError:
            logger.warning("export_slot_release_failed")


def acquire(user: User) -> Slot:
    """Take an export slot for ``user`` or raise :class:`TooManyExports`."""
    key, token = _key(user), secrets.token_hex(16)
    ttl_ms = int(settings.LATTICE_EXPORT_SLOT_TTL_SECONDS) * 1000
    try:
        taken = cast(
            "int",
            _acquire_script()(
                keys=[key], args=[int(settings.LATTICE_EXPORT_MAX_CONCURRENT), ttl_ms, token]
            ),
        )
    except redis.RedisError:
        logger.warning("export_slots_unavailable")
        raise DomainServiceUnavailable from None
    if not taken:
        raise TooManyExports
    return Slot(key, token)
