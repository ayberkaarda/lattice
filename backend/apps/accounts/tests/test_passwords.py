from __future__ import annotations

from datetime import timedelta
from typing import TYPE_CHECKING

import pytest
import time_machine
from django.core import mail
from django.utils import timezone
from rest_framework.test import APIClient

from apps.accounts.models import AccountToken, AuthSession, RevokeReason, TokenPurpose
from apps.accounts.tests.factories import DEFAULT_PASSWORD, UserFactory
from apps.accounts.tests.helpers import (
    CSRF_HEADERS,
    LOGIN,
    ME,
    PASSWORD_CHANGE,
    REFRESH,
    RESET_CONFIRM,
    RESET_REQUEST,
    bearer,
    log_in,
    token_from_last_email,
)
from apps.accounts.tokens import issue_account_token

if TYPE_CHECKING:
    from pytest_django import DjangoCaptureOnCommitCallbacks

    from apps.accounts.models import User

pytestmark = pytest.mark.django_db

NEW_PASSWORD = "a completely different passphrase"


def _request_reset(client: APIClient, email: str, capture: DjangoCaptureOnCommitCallbacks) -> str:
    with capture(execute=True):
        response = client.post(RESET_REQUEST, {"email": email})
    assert response.status_code == 202
    return token_from_last_email()


def test_password_reset_flow_revokes_every_session(
    api_client: APIClient,
    user: User,
    django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
) -> None:
    other_device = APIClient()
    login = log_in(api_client, user.email)
    log_in(other_device, user.email)

    token = _request_reset(api_client, user.email.upper(), django_capture_on_commit_callbacks)
    assert "http://localhost:4200/auth/reset-password#token=" in str(mail.outbox[-1].body)

    response = api_client.post(RESET_CONFIRM, {"token": token, "new_password": NEW_PASSWORD})

    assert response.status_code == 204
    assert set(AuthSession.objects.values_list("revoke_reason", flat=True)) == {
        RevokeReason.PASSWORD_RESET
    }
    assert api_client.get(ME, **bearer(login)).status_code == 401
    assert other_device.post(REFRESH, **CSRF_HEADERS).status_code == 401
    old = api_client.post(LOGIN, {"email": user.email, "password": DEFAULT_PASSWORD})
    assert old.status_code == 401
    log_in(api_client, user.email, NEW_PASSWORD)
    # Single use.
    again = api_client.post(RESET_CONFIRM, {"token": token, "new_password": NEW_PASSWORD})
    assert again.json()["reason"] == "INVALID_TOKEN"


def test_password_reset_applies_password_policy_without_consuming(
    api_client: APIClient,
    user: User,
    django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
) -> None:
    token = _request_reset(api_client, user.email, django_capture_on_commit_callbacks)

    weak = api_client.post(RESET_CONFIRM, {"token": token, "new_password": "short"})
    similar = api_client.post(RESET_CONFIRM, {"token": token, "new_password": user.email})

    assert weak.status_code == 422
    assert "new_password" in weak.json()["errors"]
    assert similar.status_code == 422
    # The failed attempts rolled back: the token still works.
    ok = api_client.post(RESET_CONFIRM, {"token": token, "new_password": NEW_PASSWORD})
    assert ok.status_code == 204


def test_new_reset_request_invalidates_older_link(
    api_client: APIClient,
    user: User,
    django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
) -> None:
    first = _request_reset(api_client, user.email, django_capture_on_commit_callbacks)
    second = _request_reset(api_client, user.email, django_capture_on_commit_callbacks)

    stale = api_client.post(RESET_CONFIRM, {"token": first, "new_password": NEW_PASSWORD})
    fresh = api_client.post(RESET_CONFIRM, {"token": second, "new_password": NEW_PASSWORD})

    assert stale.json()["reason"] == "INVALID_TOKEN"
    assert fresh.status_code == 204


def test_reset_link_expires_after_one_hour(api_client: APIClient, user: User) -> None:
    with time_machine.travel("2026-11-26 10:00:00+00:00", tick=False):
        token = issue_account_token(user, TokenPurpose.RESET_PASSWORD)
    with time_machine.travel("2026-11-26 11:00:01+00:00", tick=False):
        response = api_client.post(RESET_CONFIRM, {"token": token, "new_password": NEW_PASSWORD})

    assert response.json()["reason"] == "INVALID_TOKEN"


def test_reset_for_unknown_or_inactive_address_sends_nothing(
    api_client: APIClient, django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks
) -> None:
    inactive = UserFactory.create(is_active=False)

    with django_capture_on_commit_callbacks(execute=True):
        unknown = api_client.post(RESET_REQUEST, {"email": "nobody@example.com"})
        disabled = api_client.post(RESET_REQUEST, {"email": inactive.email})

    assert unknown.status_code == disabled.status_code == 202
    assert unknown.json() == disabled.json()
    assert mail.outbox == []
    assert not AccountToken.objects.exists()


def test_password_change_rotates_into_a_new_session(api_client: APIClient, user: User) -> None:
    other_device = APIClient()
    login = log_in(api_client, user.email)
    log_in(other_device, user.email)
    reset_token = issue_account_token(user, TokenPurpose.RESET_PASSWORD)

    response = api_client.post(
        PASSWORD_CHANGE,
        {"current_password": DEFAULT_PASSWORD, "new_password": NEW_PASSWORD},
        **bearer(login),
    )

    assert response.status_code == 200
    assert set(response.json()) == {"access", "access_expires_at"}
    assert api_client.get(ME, **bearer(login)).status_code == 401
    assert api_client.get(ME, **bearer(response)).status_code == 200
    assert other_device.post(REFRESH, **CSRF_HEADERS).status_code == 401
    assert api_client.post(REFRESH, **CSRF_HEADERS).status_code == 200
    assert AuthSession.objects.filter(revoke_reason=RevokeReason.PASSWORD_CHANGE).count() == 2
    assert AuthSession.objects.filter(revoked_at__isnull=True).count() == 1
    # A pending reset link stops working after a password change.
    reused = api_client.post(RESET_CONFIRM, {"token": reset_token, "new_password": "x" * 30})
    assert reused.json()["reason"] == "INVALID_TOKEN"
    log_in(APIClient(), user.email, NEW_PASSWORD)


def test_password_change_rejects_wrong_current_password(api_client: APIClient, user: User) -> None:
    login = log_in(api_client, user.email)

    response = api_client.post(
        PASSWORD_CHANGE,
        {"current_password": "not the password", "new_password": NEW_PASSWORD},
        **bearer(login),
    )

    assert response.status_code == 422
    body = response.json()
    assert body["reason"] == "INVALID_CREDENTIALS"
    assert "current_password" in body["errors"]
    assert AuthSession.objects.get().revoked_at is None
    assert api_client.get(ME, **bearer(login)).status_code == 200


def test_password_change_applies_password_policy(api_client: APIClient, user: User) -> None:
    login = log_in(api_client, user.email)

    response = api_client.post(
        PASSWORD_CHANGE,
        {"current_password": DEFAULT_PASSWORD, "new_password": "123456789012"},
        **bearer(login),
    )

    assert response.status_code == 422
    assert "new_password" in response.json()["errors"]
    log_in(APIClient(), user.email)


def test_password_change_requires_authentication(api_client: APIClient) -> None:
    response = api_client.post(
        PASSWORD_CHANGE, {"current_password": "a", "new_password": NEW_PASSWORD}
    )

    assert response.status_code == 401


def test_reset_confirm_for_deactivated_user_is_rejected(api_client: APIClient, user: User) -> None:
    token = issue_account_token(user, TokenPurpose.RESET_PASSWORD)
    user.is_active = False
    user.save(update_fields=["is_active"])

    response = api_client.post(RESET_CONFIRM, {"token": token, "new_password": NEW_PASSWORD})

    assert response.json()["reason"] == "INVALID_TOKEN"


def test_reset_token_expiry_is_one_hour_and_verification_is_one_day(user: User) -> None:
    now = timezone.now()
    with time_machine.travel(now, tick=False):
        issue_account_token(user, TokenPurpose.RESET_PASSWORD)
        issue_account_token(user, TokenPurpose.VERIFY_EMAIL)

    reset = AccountToken.objects.get(purpose=TokenPurpose.RESET_PASSWORD)
    verify = AccountToken.objects.get(purpose=TokenPurpose.VERIFY_EMAIL)
    assert reset.expires_at - reset.created_at == timedelta(hours=1)
    assert verify.expires_at - verify.created_at == timedelta(hours=24)
