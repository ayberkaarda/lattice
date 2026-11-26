"""CSRF protection for the cookie-authenticated endpoints (refresh, logout).

Both checks are required: the ``Origin`` header must be one of
``LATTICE_ALLOWED_ORIGINS``, and the request must carry ``X-Lattice-CSRF: 1``,
a custom header that a cross-site form or a simple request cannot set.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from django.conf import settings

from common.exceptions import DomainPermissionDenied, Reason

if TYPE_CHECKING:
    from rest_framework.request import Request

CSRF_HEADER = "X-Lattice-CSRF"
CSRF_HEADER_VALUE = "1"


class CsrfCheckFailed(DomainPermissionDenied):
    """The request did not prove that it came from the web app."""

    default_reason = Reason.CSRF_FAILED
    default_detail = "The request origin could not be verified."


def enforce_cookie_csrf(request: Request) -> None:
    """Reject the request unless it has an allowed Origin and the CSRF header."""
    origin = request.headers.get("Origin")
    if origin not in settings.LATTICE_ALLOWED_ORIGINS:
        raise CsrfCheckFailed
    if request.headers.get(CSRF_HEADER) != CSRF_HEADER_VALUE:
        raise CsrfCheckFailed
