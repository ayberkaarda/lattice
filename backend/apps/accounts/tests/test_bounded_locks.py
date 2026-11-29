"""Account writes wait for row locks only for a bounded time, then fail with a retryable 503.

A second connection holds the user row (``FOR UPDATE``); every service that
locks or writes that row must give up after ``LATTICE_OPERATION_LOCK_TIMEOUT_MS``
with ``ResourceBusy`` instead of waiting for the holder. The timeouts are
transaction-local and never stay on the connection afterwards.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from django.db import connection

from apps.accounts import services, sessions
from apps.accounts.cookies import REFRESH_COOKIE_NAME
from apps.accounts.models import RevokeReason, TokenPurpose
from apps.accounts.tests.factories import DEFAULT_PASSWORD, UserFactory
from apps.accounts.tests.helpers import CSRF_HEADERS, REFRESH
from apps.accounts.tokens import issue_account_token
from apps.maps.tests.concurrency import assert_bounded, hold_row
from common.db import bounded_atomic

if TYPE_CHECKING:
    from collections.abc import Callable

    from pytest_django.fixtures import Settings
    from rest_framework.test import APIClient

    from apps.accounts.models import User

pytestmark = pytest.mark.django_db(transaction=True)

LOCK_TIMEOUT_MS = 200
NEW_PASSWORD = "a different long passphrase 2026"


@pytest.fixture(autouse=True)
def _short_lock_timeout(settings: Settings) -> None:
    settings.LATTICE_OPERATION_LOCK_TIMEOUT_MS = LOCK_TIMEOUT_MS


def _calls(user: User) -> dict[str, Callable[[], object]]:
    issued = sessions.create_session(user)
    reset_token = issue_account_token(user, TokenPurpose.RESET_PASSWORD)
    verify_token = issue_account_token(user, TokenPurpose.VERIFY_EMAIL)
    return {
        "login": lambda: services.log_in(email=user.email, password=DEFAULT_PASSWORD),
        "refresh": lambda: sessions.rotate_session(issued.refresh),
        "logout": lambda: sessions.end_session(issued.refresh),
        "revoke sessions": lambda: sessions.revoke_user_sessions(user, RevokeReason.LOGOUT),
        "new session": lambda: sessions.create_session(user),
        "password change": lambda: services.change_password(
            user=user, current_password=DEFAULT_PASSWORD, new_password=NEW_PASSWORD
        ),
        "password reset": lambda: services.confirm_password_reset(
            token=reset_token, new_password=NEW_PASSWORD
        ),
        "deactivation": lambda: services.deactivate_user(user.pk),
        "verify email": lambda: services.verify_email(verify_token),
        "issue token": lambda: issue_account_token(user, TokenPurpose.VERIFY_EMAIL),
        "profile": lambda: services.update_profile(user, {"display_name": "Renamed"}),
    }


CALLS = [
    "login",
    "refresh",
    "logout",
    "revoke sessions",
    "new session",
    "password change",
    "password reset",
    "deactivation",
    "verify email",
    "issue token",
    "profile",
]


@pytest.mark.parametrize("name", CALLS)
def test_account_writes_give_up_on_a_held_user_row(name: str) -> None:
    user = UserFactory.create(is_email_verified=False)
    call = _calls(user)[name]

    assert_bounded(call, "accounts_user", user.pk)


def test_a_busy_refresh_answers_503_and_keeps_the_cookie(api_client: APIClient) -> None:
    user = UserFactory.create()
    issued = sessions.create_session(user)
    api_client.cookies[REFRESH_COOKIE_NAME] = issued.refresh
    holder, release = hold_row("accounts_user", user.pk)
    try:
        response = api_client.post(REFRESH, **CSRF_HEADERS)
    finally:
        release.set()
        holder.join()

    assert response.status_code == 503, response.content
    assert response.json()["reason"] == "SERVICE_UNAVAILABLE"
    # A transient failure must not log the client out.
    assert REFRESH_COOKIE_NAME not in response.cookies
    assert api_client.post(REFRESH, **CSRF_HEADERS).status_code == 200


def _setting(name: str) -> str:
    with connection.cursor() as cursor:
        cursor.execute("SELECT current_setting(%s)", [name])
        row = cursor.fetchone()
    assert row is not None
    return str(row[0])


def test_the_timeouts_end_with_the_transaction() -> None:
    before = (_setting("lock_timeout"), _setting("statement_timeout"))
    with bounded_atomic():
        assert _setting("lock_timeout") == f"{LOCK_TIMEOUT_MS}ms"
    assert (_setting("lock_timeout"), _setting("statement_timeout")) == before

    user = UserFactory.create()
    assert_bounded(lambda: services.deactivate_user(user.pk), "accounts_user", user.pk)
    # Also after a busy failure: the connection goes back without the timeouts.
    assert (_setting("lock_timeout"), _setting("statement_timeout")) == before
