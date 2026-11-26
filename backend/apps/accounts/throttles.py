"""DRF throttles for the authentication endpoints, counted atomically in Redis.

Rates come from ``REST_FRAMEWORK["DEFAULT_THROTTLE_RATES"]`` and may use a
period multiplier, for example ``"10/15m"`` (10 requests per 15 minutes).
Keys never contain an email address in clear text.

DRF's own ``SimpleRateThrottle`` reads the history, decides and writes it back
in separate cache calls, so parallel requests can all pass on the last slot.
Here admission is one Lua script over a sorted set per key (a sliding window):
trim, count, admit and record happen atomically on the Redis server.
"""

from __future__ import annotations

import hashlib
import re
import secrets
from collections.abc import Mapping
from functools import cache
from typing import TYPE_CHECKING, ClassVar, cast

import redis
import structlog
from django.conf import settings
from rest_framework.throttling import SimpleRateThrottle

from common.exceptions import DomainServiceUnavailable

if TYPE_CHECKING:
    from rest_framework.request import Request
    from rest_framework.views import APIView

_RATE = re.compile(r"^(?P<count>\d+)/(?P<multiplier>\d*)(?P<unit>[smhd])\w*$")
_UNIT_SECONDS = {"s": 1, "m": 60, "h": 3600, "d": 86400}
KEY_PREFIX = "lattice:"
logger = structlog.get_logger("lattice.throttle")
REDIS_TIMEOUT_SECONDS = 2.0

# KEYS[1] window key; ARGV: window (ms), limit, unique member. The clock is the
# Redis server's (TIME), so every worker shares one time base whatever its own
# clock says. Returns {1, 0} when admitted, {0, wait_ms} when the window is full.
_ADMIT = """
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local window = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
if redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[2]) then
  redis.call('ZADD', KEYS[1], now, ARGV[3])
  redis.call('PEXPIRE', KEYS[1], window)
  return {1, 0}
end
local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
return {0, tonumber(oldest[2]) + window - now}
"""


@cache
def _admit_script() -> redis.commands.core.Script:
    client = redis.Redis.from_url(
        settings.REDIS_URL,
        socket_connect_timeout=REDIS_TIMEOUT_SECONDS,
        socket_timeout=REDIS_TIMEOUT_SECONDS,
    )
    return client.register_script(_ADMIT)


class LatticeRateThrottle(SimpleRateThrottle):
    """Base throttle accepting ``<count>/<multiplier><unit>`` rates."""

    # Set by SimpleRateThrottle.__init__ from parse_rate().
    num_requests: int | None
    duration: int | None

    def parse_rate(self, rate: str | None) -> tuple[int | None, int | None]:
        """Parse ``"10/15m"`` into ``(10, 900)``."""
        if rate is None:
            return (None, None)
        match = _RATE.match(rate)
        if match is None:
            msg = f"Invalid throttle rate {rate!r}"
            raise ValueError(msg)
        multiplier = int(match["multiplier"] or 1)
        return int(match["count"]), multiplier * _UNIT_SECONDS[match["unit"]]

    def key_for(self, ident: str) -> str:
        """Return the cache key for an identity within this scope."""
        return self.cache_format % {"scope": self.scope, "ident": ident}

    def allow_request(self, request: Request, view: APIView) -> bool:
        """Admit or reject the request in one atomic Redis operation."""
        if self.rate is None or self.num_requests is None or self.duration is None:
            return True
        self.key = self.get_cache_key(request, view)
        if self.key is None:
            return True
        try:
            admitted, wait_ms = cast(
                "list[int]",
                _admit_script()(
                    keys=[KEY_PREFIX + self.key],
                    args=[self.duration * 1000, self.num_requests, secrets.token_hex(16)],
                ),
            )
        except redis.RedisError:
            # Fail closed: without the counter the limit cannot be enforced.
            logger.warning("throttle_backend_unavailable", scope=self.scope)
            raise DomainServiceUnavailable from None
        self._wait_seconds = max(int(wait_ms), 1) / 1000
        return bool(admitted)

    def wait(self) -> float | None:
        """Seconds until the oldest counted request leaves the window."""
        return getattr(self, "_wait_seconds", None)


class ClientIPThrottle(LatticeRateThrottle):
    """Counts requests per client address."""

    def get_cache_key(self, request: Request, view: APIView) -> str | None:  # noqa: ARG002
        """Key by client address."""
        return self.key_for(self.get_ident(request))


class EmailThrottle(LatticeRateThrottle):
    """Counts requests per email address named in the request body."""

    email_field: ClassVar[str] = "email"

    def get_cache_key(self, request: Request, view: APIView) -> str | None:  # noqa: ARG002
        """Key by a hash of the normalised address; skip bodies without one."""
        data = request.data
        email = data.get(self.email_field) if isinstance(data, Mapping) else None
        if not isinstance(email, str) or not email.strip():
            return None
        digest = hashlib.sha256(email.strip().casefold().encode()).hexdigest()
        return self.key_for(digest)


class UserThrottle(LatticeRateThrottle):
    """Counts requests per authenticated user (per address when anonymous)."""

    def get_cache_key(self, request: Request, view: APIView) -> str | None:  # noqa: ARG002
        """Key by user id."""
        if request.user.is_authenticated:
            return self.key_for(f"user:{request.user.pk}")
        return self.key_for(f"ip:{self.get_ident(request)}")


class LoginIPThrottle(ClientIPThrottle):
    """Login attempts per client address."""

    scope = "login_ip"


class LoginEmailThrottle(EmailThrottle):
    """Login attempts per account address."""

    scope = "login_email"


class RegisterThrottle(ClientIPThrottle):
    """Registrations per client address."""

    scope = "register"


class VerificationResendThrottle(UserThrottle):
    """Verification email requests per user."""

    scope = "verify_resend"


class PasswordResetIPThrottle(ClientIPThrottle):
    """Password reset requests per client address."""

    scope = "password_reset_ip"


class PasswordResetEmailThrottle(EmailThrottle):
    """Password reset requests per account address."""

    scope = "password_reset_email"


class TokenConfirmThrottle(ClientIPThrottle):
    """Verification and reset confirmations per client address."""

    scope = "token_confirm"


class PasswordChangeThrottle(UserThrottle):
    """Password changes (current password guesses) per user."""

    scope = "password_change"


class InvitationThrottle(UserThrottle):
    """Invitations sent per user (used by the workspaces app)."""

    scope = "invitation"
