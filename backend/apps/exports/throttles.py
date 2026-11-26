"""DRF throttles of the export endpoint (rates in ``DEFAULT_THROTTLE_RATES``)."""

from __future__ import annotations

from apps.accounts.throttles import UserThrottle


class ExportThrottle(UserThrottle):
    """Exports per user: each one reads and renders up to a whole map in memory."""

    scope = "map_export"
