"""Headers Django owns on every response it serves behind the edge.

The edge adds no headers to proxied /api, /healthz and /readyz responses
(deploy/nginx), so the backend sets its own strict policy there.
"""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING, Any

import pytest

from apps.accounts.tests.factories import UserFactory
from apps.accounts.tests.helpers import bearer, log_in
from config import asgi

if TYPE_CHECKING:
    from collections.abc import Mapping

    from django.http import HttpResponseBase
    from rest_framework.test import APIClient

pytestmark = pytest.mark.django_db

API_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
BASELINE = {
    "Content-Security-Policy": API_CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Resource-Policy": "same-origin",
}


def _assert_baseline(headers: Mapping[str, str]) -> None:
    for name, value in BASELINE.items():
        assert headers.get(name) == value, name


def _assert_not_cached(response: HttpResponseBase) -> None:
    assert "no-store" in response["Cache-Control"]


@pytest.mark.parametrize(
    ("path", "status"),
    [
        ("/api/v1/auth/me/", 401),
        ("/api/v1/workspaces/", 401),
        ("/api/v1/does-not-exist/", 404),
        ("/healthz", 200),
        ("/not-routed", 404),
    ],
)
def test_every_django_response_carries_the_strict_policy(
    api_client: APIClient, path: str, status: int
) -> None:
    response = api_client.get(path)

    assert response.status_code == status
    _assert_baseline(response.headers)


def test_authenticated_api_json_is_never_cached(api_client: APIClient) -> None:
    auth = bearer(log_in(api_client, UserFactory.create().email))

    for path in ("/api/v1/auth/me/", "/api/v1/workspaces/"):
        response = api_client.get(path, **auth)
        assert response.status_code == 200
        _assert_not_cached(response)
        _assert_baseline(response.headers)


def test_error_responses_are_never_cached(api_client: APIClient) -> None:
    response = api_client.get("/api/v1/does-not-exist/")

    _assert_not_cached(response)


def test_disallowed_host_rejection_carries_the_policy(api_client: APIClient) -> None:
    response = api_client.get("/healthz", HTTP_HOST="evil.example")

    assert response.status_code == 400
    _assert_baseline(response.headers)


@pytest.mark.django_db(transaction=True)
def test_body_limit_rejection_carries_the_policy() -> None:
    sent: list[dict[str, Any]] = []
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": "/api/v1/auth/login/",
        "raw_path": b"/api/v1/auth/login/",
        "query_string": b"",
        "root_path": "",
        "headers": [(b"host", b"testserver"), (b"content-length", b"999999999")],
        "client": ("10.0.0.1", 50000),
        "server": ("testserver", 80),
    }

    async def receive() -> dict[str, Any]:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message: Mapping[str, Any]) -> None:
        sent.append(dict(message))

    asyncio.run(asgi.application(scope, receive, send))

    start = sent[0]
    assert start["status"] == 413
    headers = {name.decode().lower(): value.decode() for name, value in start["headers"]}
    _assert_baseline({name: headers.get(name.lower(), "") for name in BASELINE})
    assert headers["cache-control"] == "no-store"


def test_baseline_headers_follow_the_csp_setting(settings: Any) -> None:  # noqa: ANN401
    from common.security import baseline_headers  # noqa: PLC0415

    assert dict(baseline_headers())["Content-Security-Policy"] == API_CSP
    settings.SECURE_CSP = {}
    assert "Content-Security-Policy" not in dict(baseline_headers())
