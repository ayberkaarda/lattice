"""Constants and helpers for the accounts API tests."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, Any

from django.core import mail

from apps.accounts.cookies import REFRESH_COOKIE_NAME
from apps.accounts.csrf import CSRF_HEADER
from apps.accounts.tests.factories import DEFAULT_PASSWORD

if TYPE_CHECKING:
    from rest_framework.response import _MonkeyPatchedResponse as TestResponse
    from rest_framework.test import APIClient

ORIGIN = "http://localhost:4200"
CSRF_HEADERS: dict[str, Any] = {
    "HTTP_ORIGIN": ORIGIN,
    f"HTTP_{CSRF_HEADER.upper().replace('-', '_')}": "1",
}
TOKEN_IN_LINK = re.compile(r"#token=([A-Za-z0-9_-]+)")

REGISTER = "/api/v1/auth/register/"
VERIFY = "/api/v1/auth/verify-email/"
RESEND = "/api/v1/auth/verify-email/resend/"
LOGIN = "/api/v1/auth/login/"
LOGOUT = "/api/v1/auth/logout/"
REFRESH = "/api/v1/auth/refresh/"
ME = "/api/v1/auth/me/"
RESET_REQUEST = "/api/v1/auth/password-reset/request/"
RESET_CONFIRM = "/api/v1/auth/password-reset/confirm/"
PASSWORD_CHANGE = "/api/v1/auth/password/change/"


def token_from_last_email() -> str:
    """Return the token in the link of the most recent email."""
    match = TOKEN_IN_LINK.search(str(mail.outbox[-1].body))
    assert match is not None
    return match.group(1)


def refresh_cookie(response: TestResponse) -> str:
    """Return the refresh token a response set."""
    return str(response.cookies[REFRESH_COOKIE_NAME].value)


def log_in(client: APIClient, email: str, password: str = DEFAULT_PASSWORD) -> TestResponse:
    """Log in through the API; the client keeps the refresh cookie."""
    response: TestResponse = client.post(LOGIN, {"email": email, "password": password})
    assert response.status_code == 200, response.content
    return response


def bearer(response: TestResponse) -> dict[str, Any]:
    """Return request kwargs authenticating with the access token of ``response``."""
    return {"HTTP_AUTHORIZATION": f"Bearer {response.json()['access']}"}
