from __future__ import annotations

from typing import TYPE_CHECKING, Any

import pytest

from apps.accounts.models import AuthSession
from apps.accounts.tests.helpers import CSRF_HEADERS, LOGOUT, ORIGIN, REFRESH, log_in

if TYPE_CHECKING:
    from rest_framework.test import APIClient

    from apps.accounts.models import User

pytestmark = pytest.mark.django_db

REJECTED_HEADERS = [
    pytest.param({}, id="no-origin-no-header"),
    pytest.param({"HTTP_ORIGIN": ORIGIN}, id="origin-without-header"),
    pytest.param({"HTTP_X_LATTICE_CSRF": "1"}, id="header-without-origin"),
    pytest.param(
        {"HTTP_ORIGIN": "https://evil.example", "HTTP_X_LATTICE_CSRF": "1"}, id="foreign-origin"
    ),
    pytest.param({"HTTP_ORIGIN": "null", "HTTP_X_LATTICE_CSRF": "1"}, id="null-origin"),
    pytest.param({"HTTP_ORIGIN": ORIGIN, "HTTP_X_LATTICE_CSRF": "0"}, id="wrong-header-value"),
    pytest.param({"HTTP_ORIGIN": ORIGIN + "/", "HTTP_X_LATTICE_CSRF": "1"}, id="origin-with-path"),
]


@pytest.mark.parametrize("headers", REJECTED_HEADERS)
@pytest.mark.parametrize("path", [REFRESH, LOGOUT])
def test_cookie_endpoints_reject_requests_without_csrf_proof(
    api_client: APIClient, user: User, path: str, headers: dict[str, Any]
) -> None:
    log_in(api_client, user.email)
    session = AuthSession.objects.get()

    response = api_client.post(path, **headers)

    assert response.status_code == 403
    assert response.json()["reason"] == "CSRF_FAILED"
    # Nothing changed: no rotation, no revocation, cookie untouched.
    assert "lattice_rt" not in str(response.cookies)
    fresh = AuthSession.objects.get()
    assert fresh.current_jti == session.current_jti
    assert fresh.revoked_at is None


@pytest.mark.parametrize("path", [REFRESH, LOGOUT])
def test_cookie_endpoints_accept_allowed_origin_with_header(
    api_client: APIClient, user: User, path: str
) -> None:
    log_in(api_client, user.email)

    response = api_client.post(path, **CSRF_HEADERS)

    assert response.status_code in {200, 204}
