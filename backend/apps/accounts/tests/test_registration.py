from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from django.core import mail

from apps.accounts.models import AccountToken, TokenPurpose, User
from apps.accounts.services import register_user
from apps.accounts.tests.factories import DEFAULT_PASSWORD, UserFactory
from apps.accounts.tests.helpers import (
    REGISTER,
    RESEND,
    VERIFY,
    bearer,
    log_in,
    token_from_last_email,
)

if TYPE_CHECKING:
    from pytest_django import DjangoCaptureOnCommitCallbacks
    from rest_framework.test import APIClient

pytestmark = pytest.mark.django_db

NEW_ACCOUNT = {
    "email": "Ada@Example.COM",
    "display_name": "Ada Lovelace",
    "password": DEFAULT_PASSWORD,
}


def test_register_verify_login_flow(
    api_client: APIClient, django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks
) -> None:
    with django_capture_on_commit_callbacks(execute=True):
        response = api_client.post(REGISTER, NEW_ACCOUNT)

    assert response.status_code == 202
    user = User.objects.get(email="ada@example.com")
    assert user.email == "Ada@example.com"  # domain normalised, local part kept
    assert user.is_email_verified is False
    assert user.password.startswith("argon2")
    assert len(mail.outbox) == 1
    assert mail.outbox[0].to == ["Ada@example.com"]
    assert "http://localhost:4200/auth/verify-email#token=" in str(mail.outbox[0].body)

    # Unverified users may log in and read their profile.
    login = log_in(api_client, "ada@EXAMPLE.com")
    assert login.json()["user"]["is_email_verified"] is False

    verified = api_client.post(VERIFY, {"token": token_from_last_email()})

    assert verified.status_code == 200
    assert verified.json()["is_email_verified"] is True
    assert User.objects.get(pk=user.pk).is_email_verified is True
    me = api_client.get("/api/v1/auth/me/", **bearer(login))
    assert me.json()["is_email_verified"] is True


def test_register_rejects_weak_password(api_client: APIClient) -> None:
    response = api_client.post(REGISTER, {**NEW_ACCOUNT, "password": "short"})

    assert response.status_code == 422
    body = response.json()
    assert body["reason"] == "INVALID_PAYLOAD"
    assert "password" in body["errors"]
    assert response["Content-Type"] == "application/problem+json"
    assert not User.objects.exists()


@pytest.mark.parametrize(
    "password",
    ["ada lovelace example", "123456789012345", "password1234"],
)
def test_register_applies_every_password_validator(api_client: APIClient, password: str) -> None:
    response = api_client.post(
        REGISTER,
        {"email": "ada.lovelace@example.com", "display_name": "Ada Lovelace", "password": password},
    )

    assert response.status_code == 422
    assert "password" in response.json()["errors"]


@pytest.mark.parametrize(
    "payload",
    [
        {"email": "not-an-email", "display_name": "Ada", "password": DEFAULT_PASSWORD},
        {"email": "a@example.com", "display_name": "   ", "password": DEFAULT_PASSWORD},
        {"email": "a@example.com", "display_name": "Ada\u0000", "password": DEFAULT_PASSWORD},
        {"email": "a@example.com", "display_name": "x" * 101, "password": DEFAULT_PASSWORD},
        {"email": "a@example.com", "display_name": "Ada", "password": "x" * 1025},
        {"email": "a@example.com", "display_name": "Ada"},
    ],
)
def test_register_validates_input(api_client: APIClient, payload: dict[str, str]) -> None:
    response = api_client.post(REGISTER, payload)

    assert response.status_code == 422
    assert response.json()["reason"] == "INVALID_PAYLOAD"


def test_register_rejects_non_json_bodies(api_client: APIClient) -> None:
    form = api_client.post(REGISTER, NEW_ACCOUNT, format="multipart")
    broken = api_client.post(REGISTER, "{not json", content_type="application/json")

    assert form.status_code == 415
    assert form.json()["reason"] == "UNSUPPORTED_MEDIA_TYPE"
    assert broken.status_code == 400
    assert broken.json()["reason"] == "MALFORMED_REQUEST"


def test_register_existing_address_notifies_owner_and_creates_nothing(
    api_client: APIClient, django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks
) -> None:
    owner = UserFactory.create(email="ada@example.com")

    with django_capture_on_commit_callbacks(execute=True):
        response = api_client.post(REGISTER, {**NEW_ACCOUNT, "email": "ADA@example.com"})

    assert response.status_code == 202
    assert User.objects.count() == 1
    owner.refresh_from_db()
    assert owner.display_name != "Ada Lovelace"
    assert len(mail.outbox) == 1
    assert mail.outbox[0].subject == "You already have a Lattice account"
    assert "#token=" not in str(mail.outbox[0].body)


def test_register_existing_inactive_address_sends_nothing(
    django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
) -> None:
    UserFactory.create(email="ada@example.com", is_active=False)

    with django_capture_on_commit_callbacks(execute=True):
        register_user(email="ada@example.com", display_name="Ada", password=DEFAULT_PASSWORD)

    assert mail.outbox == []


def test_register_race_on_unique_index_is_treated_as_existing(
    monkeypatch: pytest.MonkeyPatch,
    django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
) -> None:
    winner = UserFactory.create(email="ada@example.com")
    calls = iter([None, winner])
    # The first lookup misses (the concurrent insert is not visible yet).
    monkeypatch.setattr("apps.accounts.selectors.find_user_by_email", lambda _email: next(calls))

    with django_capture_on_commit_callbacks(execute=True):
        register_user(email="ada@example.com", display_name="Ada", password=DEFAULT_PASSWORD)

    assert User.objects.count() == 1
    assert [message.subject for message in mail.outbox] == ["You already have a Lattice account"]


def test_resend_verification_invalidates_previous_link(
    api_client: APIClient, django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks
) -> None:
    with django_capture_on_commit_callbacks(execute=True):
        api_client.post(REGISTER, NEW_ACCOUNT)
    first = token_from_last_email()
    login = log_in(api_client, NEW_ACCOUNT["email"])

    with django_capture_on_commit_callbacks(execute=True):
        resent = api_client.post(RESEND, **bearer(login))

    assert resent.status_code == 202
    second = token_from_last_email()
    assert second != first
    assert api_client.post(VERIFY, {"token": first}).json()["reason"] == "INVALID_TOKEN"
    assert api_client.post(VERIFY, {"token": second}).status_code == 200


def test_resend_for_verified_user_sends_nothing(
    api_client: APIClient,
    django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
) -> None:
    user = UserFactory.create()
    login = log_in(api_client, user.email)

    with django_capture_on_commit_callbacks(execute=True):
        response = api_client.post(RESEND, **bearer(login))

    assert response.status_code == 202
    assert mail.outbox == []
    assert not AccountToken.objects.filter(purpose=TokenPurpose.VERIFY_EMAIL).exists()


def test_resend_requires_authentication(api_client: APIClient) -> None:
    response = api_client.post(RESEND)

    assert response.status_code == 401
    assert response.json()["reason"] == "NOT_AUTHENTICATED"
    assert response["WWW-Authenticate"].startswith("Bearer")


def test_verify_twice_is_rejected(
    api_client: APIClient, django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks
) -> None:
    with django_capture_on_commit_callbacks(execute=True):
        api_client.post(REGISTER, NEW_ACCOUNT)
    token = token_from_last_email()

    first = api_client.post(VERIFY, {"token": token})
    second = api_client.post(VERIFY, {"token": token})

    assert first.status_code == 200
    assert second.status_code == 422
    assert second.json()["reason"] == "INVALID_TOKEN"
