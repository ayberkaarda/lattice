"""The refresh-token cookie.

``__Host-lattice_rt`` is ``HttpOnly; Secure; SameSite=Strict; Path=/`` with
no ``Domain``. The ``__Host-`` prefix makes browsers refuse any such cookie
that has a ``Domain``, another path or no ``Secure`` flag, so a sibling site
under the same parent domain can neither plant nor overwrite it. It is set and
cleared with identical attributes. The cookie is only read by the refresh and
logout endpoints, which also require the Origin and CSRF header checks.

Name and ``Secure`` come from settings so that development over plain
``http://`` can opt into a separate, non-secure cookie
(``LATTICE_DEV_INSECURE_COOKIE``); production settings refuse that option.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from django.conf import settings
from django.utils import timezone

if TYPE_CHECKING:
    from datetime import datetime

    from django.http import HttpResponse
    from rest_framework.request import Request

REFRESH_COOKIE_NAME = "__Host-lattice_rt"
DEV_REFRESH_COOKIE_NAME = "lattice_rt_dev"
REFRESH_COOKIE_PATH = "/"


def refresh_cookie_name() -> str:
    """Return the configured cookie name (``__Host-lattice_rt`` outside development)."""
    name: str = settings.LATTICE_REFRESH_COOKIE_NAME
    return name


def _write(response: HttpResponse, value: str, max_age: int) -> None:
    response.set_cookie(
        refresh_cookie_name(),
        value,
        max_age=max_age,
        path=REFRESH_COOKIE_PATH,
        domain=None,
        secure=settings.LATTICE_REFRESH_COOKIE_SECURE,
        httponly=True,
        samesite="Strict",
    )


def set_refresh_cookie(response: HttpResponse, token: str, expires_at: datetime) -> None:
    """Store ``token`` until ``expires_at``."""
    _write(response, token, max(0, int((expires_at - timezone.now()).total_seconds())))


def clear_refresh_cookie(response: HttpResponse) -> None:
    """Expire the cookie immediately."""
    _write(response, "", 0)


def read_refresh_cookie(request: Request) -> str | None:
    """Return the refresh token sent by the browser, if any."""
    return request.COOKIES.get(refresh_cookie_name()) or None
