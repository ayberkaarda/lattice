"""DRF throttle of the operation endpoints, backed by the shared token bucket.

REST submissions, undos and redos draw from the same per-user bucket as the
``op.submit`` frames of that user's WebSocket connections
(:mod:`common.ratelimit`, specification 4.6). Rejections become 429
``RATE_LIMITED`` with ``Retry-After``; an unreachable Redis becomes 503
``SERVICE_UNAVAILABLE`` (fail closed, ADR 0004).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, ClassVar

import structlog

from apps.accounts.throttles import LatticeRateThrottle
from common.exceptions import DomainServiceUnavailable
from common.ratelimit import (
    Bucket,
    BucketRate,
    RateLimitUnavailable,
    get_limiter,
    operation_buckets,
)

if TYPE_CHECKING:
    from rest_framework.request import Request
    from rest_framework.views import APIView

logger = structlog.get_logger("lattice.throttle")


class OperationThrottle(LatticeRateThrottle):
    """Operation submissions, undos and redos over REST per user."""

    scope = "operations"
    # The bucket rate comes from the LATTICE_RATE_LIMIT_OPERATIONS_* settings,
    # not from DEFAULT_THROTTLE_RATES. A "<count>/<period>" entry for the scope
    # placed here overrides it (burst = count, refill = count per period); the
    # override exists for tests and is empty otherwise.
    THROTTLE_RATES: ClassVar[dict[str, str | None]] = {}  # type: ignore[misc]

    def get_rate(self) -> str | None:
        """Return the override rate, or ``None`` when the settings apply."""
        return self.THROTTLE_RATES.get(self.scope)

    def get_cache_key(self, request: Request, view: APIView) -> str | None:  # noqa: ARG002
        """Key by user id (by address for anonymous callers, which are rejected earlier)."""
        if request.user.is_authenticated:
            return str(request.user.pk)
        return f"ip:{self.get_ident(request)}"

    def allow_request(self, request: Request, view: APIView) -> bool:
        """Take one token from the caller's operation bucket."""
        ident = self.get_cache_key(request, view)
        (bucket,) = operation_buckets(ident)
        if self.num_requests is not None and self.duration is not None:
            bucket = Bucket(
                bucket.key, BucketRate(self.num_requests / self.duration, self.num_requests)
            )
        try:
            decision = get_limiter().take(bucket)
        except RateLimitUnavailable:
            # Fail closed: without the bucket the limit cannot be enforced.
            logger.warning("throttle_backend_unavailable", scope=self.scope)
            raise DomainServiceUnavailable from None
        self._wait_seconds = decision.retry_after
        return decision.allowed
