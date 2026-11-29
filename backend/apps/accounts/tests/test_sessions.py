from __future__ import annotations

import threading
from datetime import timedelta
from typing import TYPE_CHECKING

import pytest
import time_machine
from django.db import connection
from django.utils import timezone
from rest_framework.test import APIClient
from rest_framework_simplejwt.token_blacklist.models import BlacklistedToken, OutstandingToken

from apps.accounts import sessions
from apps.accounts.cookies import REFRESH_COOKIE_NAME, REFRESH_COOKIE_PATH
from apps.accounts.models import AuthSession, RevokeReason
from apps.accounts.signals import sessions_revoked
from apps.accounts.tests.factories import UserFactory
from apps.accounts.tests.helpers import (
    CSRF_HEADERS,
    LOGIN,
    LOGOUT,
    ME,
    REFRESH,
    bearer,
    log_in,
    refresh_cookie,
)

if TYPE_CHECKING:
    from pytest_django import DjangoAssertNumQueries, DjangoCaptureOnCommitCallbacks
    from rest_framework.response import _MonkeyPatchedResponse as TestResponse

    from apps.accounts.models import User

pytestmark = pytest.mark.django_db


def _refresh(client: APIClient, token: str | None = None) -> TestResponse:
    if token is not None:
        client.cookies[REFRESH_COOKIE_NAME] = token
    return client.post(REFRESH, **CSRF_HEADERS)


def test_login_sets_hardened_refresh_cookie(api_client: APIClient, user: User) -> None:
    with time_machine.travel("2026-11-26 12:00:00+00:00", tick=False):
        response = log_in(api_client, user.email)

    cookie = response.cookies[REFRESH_COOKIE_NAME]
    assert cookie["path"] == REFRESH_COOKIE_PATH == "/"
    assert cookie["domain"] == ""
    assert cookie["httponly"] is True
    assert cookie["secure"] is True
    assert cookie["samesite"] == "Strict"
    assert int(cookie["max-age"]) == 14 * 24 * 3600
    body = response.json()
    assert set(body) == {"access", "access_expires_at", "user"}
    assert body["user"]["email"] == user.email
    assert "refresh" not in body
    assert response["Cache-Control"] == "no-store, private"
    user.refresh_from_db()
    assert user.last_login is not None


def test_access_token_lifetime_is_15_minutes(api_client: APIClient, user: User) -> None:
    with time_machine.travel("2026-11-26 12:00:00+00:00", tick=False):
        response = log_in(api_client, user.email)
        assert response.json()["access_expires_at"] == "2026-11-26T12:15:00Z"
        assert api_client.get(ME, **bearer(response)).status_code == 200

    with time_machine.travel("2026-11-26 12:15:01+00:00", tick=False):
        expired = api_client.get(ME, **bearer(response))

    assert expired.status_code == 401
    assert expired.json()["reason"] == "AUTHENTICATION_FAILED"


@pytest.mark.parametrize(
    ("email", "password"),
    [("user0@example.com", "wrong password here"), ("nobody@example.com", "irrelevant pw!")],
)
def test_login_failures_are_indistinguishable(
    api_client: APIClient, email: str, password: str
) -> None:
    UserFactory.create(email="user0@example.com")

    response = api_client.post(LOGIN, {"email": email, "password": password})

    assert response.status_code == 401
    assert response.json() == {
        "type": "urn:lattice:problem:invalid-credentials",
        "title": "Unauthorized",
        "status": 401,
        "detail": "The email address or password is incorrect.",
        "reason": "INVALID_CREDENTIALS",
        "instance": LOGIN,
    }
    assert REFRESH_COOKIE_NAME not in response.cookies


def test_inactive_user_cannot_log_in(api_client: APIClient) -> None:
    inactive = UserFactory.create(is_active=False)

    response = api_client.post(LOGIN, {"email": inactive.email, "password": "x" * 20})

    assert response.json()["reason"] == "INVALID_CREDENTIALS"


def test_login_is_case_insensitive_on_email(api_client: APIClient) -> None:
    UserFactory.create(email="ada@example.com")

    log_in(api_client, "ADA@Example.com")


def test_refresh_rotates_and_old_access_keeps_working(api_client: APIClient, user: User) -> None:
    login = log_in(api_client, user.email)
    first = refresh_cookie(login)

    response = _refresh(api_client)

    assert response.status_code == 200
    second = refresh_cookie(response)
    assert second != first
    assert set(response.json()) == {"access", "access_expires_at"}
    assert api_client.get(ME, **bearer(response)).status_code == 200
    assert api_client.get(ME, **bearer(login)).status_code == 200
    session = AuthSession.objects.get()
    assert session.previous_jti is not None
    assert BlacklistedToken.objects.filter(token__jti=session.previous_jti.hex).exists()


def test_refresh_with_previous_token_in_grace_returns_same_successor(
    api_client: APIClient, user: User
) -> None:
    first = refresh_cookie(log_in(api_client, user.email))
    with time_machine.travel(timezone.now(), tick=False) as traveller:
        successor = refresh_cookie(_refresh(api_client, first))
        traveller.shift(timedelta(seconds=9))

        retry = _refresh(api_client, first)

    assert retry.status_code == 200
    assert refresh_cookie(retry) == successor
    assert AuthSession.objects.get().revoked_at is None
    # The successor still rotates normally afterwards.
    assert _refresh(api_client, successor).status_code == 200


def test_refresh_with_previous_token_after_grace_revokes_family(
    api_client: APIClient,
    user: User,
    django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
) -> None:
    login = log_in(api_client, user.email)
    first = refresh_cookie(login)
    with time_machine.travel(timezone.now(), tick=False) as traveller:
        successor = refresh_cookie(_refresh(api_client, first))
        traveller.shift(timedelta(seconds=11))
        received: list[dict[str, object]] = []

        def record(**kwargs: object) -> None:
            received.append(kwargs)

        sessions_revoked.connect(record, weak=False)
        try:
            with django_capture_on_commit_callbacks(execute=True):
                replay = _refresh(api_client, first)
        finally:
            sessions_revoked.disconnect(record)

        assert replay.status_code == 401
        assert replay.json()["reason"] == "AUTHENTICATION_FAILED"
        assert replay.cookies[REFRESH_COOKIE_NAME].value == ""
        assert replay.cookies[REFRESH_COOKIE_NAME]["max-age"] == 0
        session = AuthSession.objects.get()
        assert session.revoke_reason == RevokeReason.REUSE_DETECTED
        # The legitimate successor and the access token die with the family.
        assert _refresh(api_client, successor).status_code == 401
        assert api_client.get(ME, **bearer(login)).status_code == 401
    assert received == [
        {
            "signal": sessions_revoked,
            "sender": AuthSession,
            "user_id": user.id,
            "session_ids": [session.id],
            "reason": RevokeReason.REUSE_DETECTED,
        }
    ]


def test_refresh_with_older_token_revokes_family_even_inside_grace(
    api_client: APIClient, user: User
) -> None:
    first = refresh_cookie(log_in(api_client, user.email))
    second = refresh_cookie(_refresh(api_client, first))
    third = refresh_cookie(_refresh(api_client, second))

    replay = _refresh(api_client, first)

    assert replay.status_code == 401
    assert _refresh(api_client, third).status_code == 401


def test_concurrent_refresh_with_one_token_is_serialised(transactional_db: None) -> None:  # noqa: ARG001
    user = UserFactory.create()
    token = sessions.create_session(user).refresh
    barrier = threading.Barrier(4)
    results: list[tuple[int, str]] = []
    lock = threading.Lock()

    def refresh() -> None:
        client = APIClient()
        try:
            barrier.wait(timeout=10)
            response = _refresh(client, token)
            with lock:
                results.append((response.status_code, refresh_cookie(response)))
        finally:
            connection.close()

    threads = [threading.Thread(target=refresh) for _ in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert [status for status, _ in results] == [200, 200, 200, 200]
    assert len({cookie for _, cookie in results}) == 1
    session = AuthSession.objects.get()
    assert session.revoked_at is None
    # One rotation only: the first token and its single successor.
    assert OutstandingToken.objects.count() == 2


@pytest.mark.parametrize(
    "token",
    [None, "", "not-a-jwt", "a.b.c"],
)
def test_refresh_rejects_missing_or_malformed_cookie(
    api_client: APIClient, token: str | None
) -> None:
    response = _refresh(api_client, token)

    assert response.status_code == 401
    expected = "NOT_AUTHENTICATED" if not token else "AUTHENTICATION_FAILED"
    assert response.json()["reason"] == expected
    assert response.cookies[REFRESH_COOKIE_NAME].value == ""


def test_refresh_rejects_access_token_in_cookie(api_client: APIClient, user: User) -> None:
    login = log_in(api_client, user.email)

    response = _refresh(api_client, login.json()["access"])

    assert response.status_code == 401


def test_refresh_rejects_expired_session(api_client: APIClient, user: User) -> None:
    token = refresh_cookie(log_in(api_client, user.email))

    with time_machine.travel(timezone.now() + timedelta(days=14, seconds=1)):
        response = _refresh(api_client, token)

    assert response.status_code == 401


def test_refresh_rejects_deactivated_user(api_client: APIClient, user: User) -> None:
    token = refresh_cookie(log_in(api_client, user.email))
    user.is_active = False
    user.save(update_fields=["is_active"])

    assert _refresh(api_client, token).status_code == 401


def test_refresh_rejects_token_of_deleted_session(api_client: APIClient, user: User) -> None:
    token = refresh_cookie(log_in(api_client, user.email))
    AuthSession.objects.all().delete()

    assert _refresh(api_client, token).status_code == 401


def test_logout_revokes_session_and_clears_cookie(api_client: APIClient, user: User) -> None:
    login = log_in(api_client, user.email)
    token = refresh_cookie(login)

    response = api_client.post(LOGOUT, **CSRF_HEADERS)

    assert response.status_code == 204
    cookie = response.cookies[REFRESH_COOKIE_NAME]
    assert cookie.value == ""
    assert cookie["max-age"] == 0
    assert cookie["path"] == REFRESH_COOKIE_PATH
    assert cookie["httponly"] is True
    assert cookie["secure"] is True
    assert cookie["samesite"] == "Strict"
    session = AuthSession.objects.get()
    assert session.revoke_reason == RevokeReason.LOGOUT
    assert BlacklistedToken.objects.filter(token__jti=session.current_jti.hex).exists()
    assert _refresh(api_client, token).status_code == 401
    assert api_client.get(ME, **bearer(login)).status_code == 401


@pytest.mark.parametrize("token", [None, "garbage"])
def test_logout_without_valid_cookie_still_succeeds(
    api_client: APIClient, token: str | None
) -> None:
    if token is not None:
        api_client.cookies[REFRESH_COOKIE_NAME] = token

    response = api_client.post(LOGOUT, **CSRF_HEADERS)

    assert response.status_code == 204
    assert response.cookies[REFRESH_COOKIE_NAME].value == ""


def test_logout_twice_and_after_deletion(api_client: APIClient, user: User) -> None:
    token = refresh_cookie(log_in(api_client, user.email))
    assert api_client.post(LOGOUT, **CSRF_HEADERS).status_code == 204

    api_client.cookies[REFRESH_COOKIE_NAME] = token
    assert api_client.post(LOGOUT, **CSRF_HEADERS).status_code == 204
    AuthSession.objects.all().delete()
    api_client.cookies[REFRESH_COOKIE_NAME] = token
    assert api_client.post(LOGOUT, **CSRF_HEADERS).status_code == 204


def test_sessions_are_independent(user: User) -> None:
    laptop, phone = APIClient(), APIClient()
    log_in(laptop, user.email)
    phone_login = log_in(phone, user.email)

    laptop.post(LOGOUT, **CSRF_HEADERS)

    assert phone.get(ME, **bearer(phone_login)).status_code == 200
    assert _refresh(phone).status_code == 200


def test_access_token_without_session_claim_is_rejected(api_client: APIClient, user: User) -> None:
    from rest_framework_simplejwt.tokens import AccessToken  # noqa: PLC0415

    token = AccessToken.for_user(user)

    response = api_client.get(ME, HTTP_AUTHORIZATION=f"Bearer {token}")

    assert response.status_code == 401


def test_me_and_refresh_query_counts(
    api_client: APIClient, user: User, django_assert_num_queries: DjangoAssertNumQueries
) -> None:
    login = log_in(api_client, user.email)

    with django_assert_num_queries(1):
        assert api_client.get(ME, **bearer(login)).status_code == 200
    # Lock the user, lock the session, blacklist the old jti (select + insert),
    # update the session, record the new jti, plus savepoint bookkeeping and the
    # transaction's lock/statement timeouts (common.db.bounded_atomic).
    with django_assert_num_queries(9):
        assert _refresh(api_client).status_code == 200


def test_login_query_count(
    api_client: APIClient, user: User, django_assert_num_queries: DjangoAssertNumQueries
) -> None:
    # User lookup, user lock + recheck, last_login update, session insert,
    # outstanding token insert, plus savepoint bookkeeping and the transaction's
    # lock/statement timeouts (set once, also for the nested session insert).
    with django_assert_num_queries(10):
        log_in(api_client, user.email)
