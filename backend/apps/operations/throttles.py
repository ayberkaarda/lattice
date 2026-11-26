"""DRF throttles of the operation endpoints (rates in ``DEFAULT_THROTTLE_RATES``)."""

from __future__ import annotations

from apps.accounts.throttles import UserThrottle


class OperationThrottle(UserThrottle):
    """Operation submissions, undos and redos over REST per user."""

    scope = "operations"
