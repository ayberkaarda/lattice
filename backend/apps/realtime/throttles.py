"""DRF throttle of the ticket endpoint (rate in ``DEFAULT_THROTTLE_RATES``)."""

from __future__ import annotations

from apps.accounts.throttles import UserThrottle


class TicketThrottle(UserThrottle):
    """Realtime tickets per user: every handshake and every ``auth.renew`` needs one."""

    scope = "realtime_ticket"
