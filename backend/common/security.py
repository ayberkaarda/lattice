"""Response headers the backend owns on everything it serves.

The edge proxy adds no headers to proxied ``/api``, ``/healthz`` and ``/readyz``
responses (``deploy/nginx``), so Django sets its own strict policy:

* ``Content-Security-Policy`` from ``SECURE_CSP`` (Django's CSP middleware) -
  JSON never needs to load anything;
* ``X-Content-Type-Options``, ``Referrer-Policy``, ``X-Frame-Options`` and
  ``Cross-Origin-Opener-Policy`` from Django's security settings;
* ``Cross-Origin-Resource-Policy: same-origin`` (below);
* ``Cache-Control: no-store, private`` on every ``/api/`` response that does not
  set its own caching, because API responses are per-user data.

Responses produced before Django runs (the ASGI body-size limit) use
:func:`baseline_headers` so they carry the same set.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from django.conf import settings
from django.utils.csp import CSP, build_policy

if TYPE_CHECKING:
    from collections.abc import Callable

    from django.http import HttpRequest, HttpResponseBase

API_PATH_PREFIX = "/api/"
NO_STORE = "no-store, private"
CROSS_ORIGIN_RESOURCE_POLICY = "same-origin"


def baseline_headers() -> list[tuple[str, str]]:
    """Return the security headers for a response built outside Django."""
    headers = [
        ("X-Content-Type-Options", "nosniff"),
        ("Referrer-Policy", settings.SECURE_REFERRER_POLICY),
        ("X-Frame-Options", settings.X_FRAME_OPTIONS),
        ("Cross-Origin-Opener-Policy", settings.SECURE_CROSS_ORIGIN_OPENER_POLICY),
        ("Cross-Origin-Resource-Policy", CROSS_ORIGIN_RESOURCE_POLICY),
        ("Cache-Control", "no-store"),
    ]
    if settings.SECURE_CSP:
        headers.insert(0, (str(CSP.HEADER_ENFORCE), build_policy(settings.SECURE_CSP)))
    return headers


class ResponseHeadersMiddleware:
    """Add CORP to every response and ``no-store`` to uncached API responses."""

    def __init__(self, get_response: Callable[[HttpRequest], HttpResponseBase]) -> None:
        self.get_response = get_response

    def __call__(self, request: HttpRequest) -> HttpResponseBase:
        """Set the headers unless the view chose its own."""
        response = self.get_response(request)
        response.headers.setdefault("Cross-Origin-Resource-Policy", CROSS_ORIGIN_RESOURCE_POLICY)
        if request.path.startswith(API_PATH_PREFIX) and "Cache-Control" not in response:
            response["Cache-Control"] = NO_STORE
        return response
