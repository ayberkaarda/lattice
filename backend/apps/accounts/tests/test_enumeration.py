"""Responses must not reveal whether an address has an account."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from django.contrib.auth.hashers import Argon2PasswordHasher

from apps.accounts.tests.factories import DEFAULT_PASSWORD, UserFactory
from apps.accounts.tests.helpers import LOGIN, REGISTER, RESET_REQUEST

if TYPE_CHECKING:
    from pytest_django import DjangoAssertNumQueries, DjangoCaptureOnCommitCallbacks
    from rest_framework.test import APIClient

pytestmark = pytest.mark.django_db

KNOWN = "known@example.com"
UNKNOWN = "unknown@example.com"


def _comparable(response: object) -> tuple[int, object, dict[str, str]]:
    headers = {
        name: value
        for name, value in response.headers.items()  # type: ignore[attr-defined]
        if name not in {"X-Request-ID", "Content-Length"}
    }
    return response.status_code, response.json(), headers  # type: ignore[attr-defined]


@pytest.fixture
def hasher_calls(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Record every Argon2 hash and verify, the dominant cost of these requests."""
    calls: list[str] = []
    encode, verify = Argon2PasswordHasher.encode, Argon2PasswordHasher.verify

    def counting_encode(self: Argon2PasswordHasher, password: str, salt: str) -> str:
        calls.append("encode")
        return encode(self, password, salt)

    def counting_verify(self: Argon2PasswordHasher, password: str, encoded: str) -> bool:
        calls.append("verify")
        return verify(self, password, encoded)

    monkeypatch.setattr(Argon2PasswordHasher, "encode", counting_encode)
    monkeypatch.setattr(Argon2PasswordHasher, "verify", counting_verify)
    return calls


def test_register_responses_are_identical(
    api_client: APIClient,
    hasher_calls: list[str],
    django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
) -> None:
    UserFactory.create(email=KNOWN)
    body = {"display_name": "Someone", "password": DEFAULT_PASSWORD}

    with django_capture_on_commit_callbacks(execute=True) as known_callbacks:
        known = api_client.post(REGISTER, {**body, "email": KNOWN})
    known_work = list(hasher_calls)
    hasher_calls.clear()
    with django_capture_on_commit_callbacks(execute=True) as unknown_callbacks:
        unknown = api_client.post(REGISTER, {**body, "email": UNKNOWN})

    assert _comparable(known) == _comparable(unknown)
    # Same expensive work and the same number of enqueued emails either way.
    assert known_work == hasher_calls == ["encode"]
    assert len(known_callbacks) == len(unknown_callbacks) == 1


def test_password_reset_request_responses_are_identical(
    api_client: APIClient,
    django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
) -> None:
    UserFactory.create(email=KNOWN)

    # The lookup happens in the task, so the request does no database work at all.
    with django_capture_on_commit_callbacks(execute=False) as known_callbacks:
        known = api_client.post(RESET_REQUEST, {"email": KNOWN})
    with django_capture_on_commit_callbacks(execute=False) as unknown_callbacks:
        unknown = api_client.post(RESET_REQUEST, {"email": UNKNOWN})

    assert _comparable(known) == _comparable(unknown)
    assert len(known_callbacks) == len(unknown_callbacks) == 1


def test_password_reset_request_runs_no_queries(
    api_client: APIClient,
    django_assert_num_queries: DjangoAssertNumQueries,
) -> None:
    UserFactory.create(email=KNOWN)

    for email in (KNOWN, UNKNOWN):
        with django_assert_num_queries(0):
            api_client.post(RESET_REQUEST, {"email": email})


def test_login_failures_cost_the_same(api_client: APIClient, hasher_calls: list[str]) -> None:
    UserFactory.create(email=KNOWN)

    wrong_password = api_client.post(LOGIN, {"email": KNOWN, "password": "wrong password!"})
    wrong_password_work = list(hasher_calls)
    hasher_calls.clear()
    unknown_user = api_client.post(LOGIN, {"email": UNKNOWN, "password": "wrong password!"})

    assert _comparable(wrong_password) == _comparable(unknown_user)
    assert wrong_password_work == ["verify"]
    assert hasher_calls == ["encode"]
