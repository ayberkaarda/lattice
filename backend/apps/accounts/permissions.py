"""DRF permission classes provided by the accounts app."""

from __future__ import annotations

from typing import TYPE_CHECKING

from rest_framework.permissions import BasePermission

from common.exceptions import DomainPermissionDenied, Reason

if TYPE_CHECKING:
    from rest_framework.request import Request
    from rest_framework.views import APIView


class EmailNotVerified(DomainPermissionDenied):
    """The action needs a verified email address."""

    default_reason = Reason.EMAIL_NOT_VERIFIED
    default_detail = "Verify your email address first."


class IsEmailVerified(BasePermission):
    """Allow authenticated users whose email address is verified.

    Use together with ``IsAuthenticated`` (listed first) so that anonymous
    requests still get 401. Unverified users get 403 ``EMAIL_NOT_VERIFIED``.
    """

    def has_permission(self, request: Request, view: APIView) -> bool:  # noqa: ARG002
        """Raise ``EmailNotVerified`` for an unverified user."""
        user = request.user
        if not user.is_authenticated:
            return False
        if not getattr(user, "is_email_verified", False):
            raise EmailNotVerified
        return True
