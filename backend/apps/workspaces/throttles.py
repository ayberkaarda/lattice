"""DRF throttles of the workspaces app (rates in ``DEFAULT_THROTTLE_RATES``)."""

from __future__ import annotations

from apps.accounts.throttles import UserThrottle


class InvitationAcceptThrottle(UserThrottle):
    """Invitation acceptance attempts per user."""

    scope = "invitation_accept"
