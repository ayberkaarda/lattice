"""DRF throttles of the map endpoints (rates in ``DEFAULT_THROTTLE_RATES``)."""

from __future__ import annotations

from apps.accounts.throttles import UserThrottle


class DuplicateThrottle(UserThrottle):
    """Map duplications per user (each one may copy a whole map)."""

    scope = "map_duplicate"
