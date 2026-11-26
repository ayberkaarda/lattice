from __future__ import annotations

import hashlib
from typing import TYPE_CHECKING

import pytest
from django.db import transaction
from rest_framework.test import APIClient

from apps.accounts.models import AccountToken, TokenPurpose
from apps.accounts.tests.helpers import RESET_CONFIRM, VERIFY
from apps.accounts.tokens import (
    InvalidAccountToken,
    consume_account_token,
    hash_token,
    issue_account_token,
)

if TYPE_CHECKING:
    from apps.accounts.models import User

pytestmark = pytest.mark.django_db

NEW_PASSWORD = "a completely different passphrase"


def test_only_the_sha256_hash_is_stored(user: User) -> None:
    raw = issue_account_token(user, TokenPurpose.VERIFY_EMAIL)

    token = AccountToken.objects.get()
    assert bytes(token.token_hash) == hashlib.sha256(raw.encode()).digest()
    assert raw.encode() not in bytes(token.token_hash)
    assert len(raw) >= 43  # 256 random bits, URL-safe base64
    assert token.email == user.email


def test_verification_token_is_rejected_by_reset_endpoint(user: User) -> None:
    client = APIClient()
    raw = issue_account_token(user, TokenPurpose.VERIFY_EMAIL)

    wrong = client.post(RESET_CONFIRM, {"token": raw, "new_password": NEW_PASSWORD})
    right = client.post(VERIFY, {"token": raw})

    assert wrong.json()["reason"] == "INVALID_TOKEN"
    # The wrong-purpose attempt did not consume the token.
    assert right.status_code == 200


def test_reset_token_is_rejected_by_verify_endpoint(user: User) -> None:
    client = APIClient()
    user.is_email_verified = False
    user.save(update_fields=["is_email_verified"])
    raw = issue_account_token(user, TokenPurpose.RESET_PASSWORD)

    wrong = client.post(VERIFY, {"token": raw})
    right = client.post(RESET_CONFIRM, {"token": raw, "new_password": NEW_PASSWORD})

    assert wrong.json()["reason"] == "INVALID_TOKEN"
    user.refresh_from_db()
    assert user.is_email_verified is False
    assert right.status_code == 204


def test_tokens_of_different_purposes_do_not_revoke_each_other(user: User) -> None:
    verify = issue_account_token(user, TokenPurpose.VERIFY_EMAIL)
    issue_account_token(user, TokenPurpose.RESET_PASSWORD)

    with transaction.atomic():
        assert consume_account_token(verify, TokenPurpose.VERIFY_EMAIL) == user


def test_token_bound_to_the_address_at_issue_time(user: User) -> None:
    raw = issue_account_token(user, TokenPurpose.VERIFY_EMAIL)
    user.email = "changed@example.com"
    user.save(update_fields=["email"])

    with pytest.raises(InvalidAccountToken), transaction.atomic():
        consume_account_token(raw, TokenPurpose.VERIFY_EMAIL)


def test_consumption_sets_used_at(user: User) -> None:
    raw = issue_account_token(user, TokenPurpose.RESET_PASSWORD)

    with transaction.atomic():
        consume_account_token(raw, TokenPurpose.RESET_PASSWORD)

    assert AccountToken.objects.get().used_at is not None
    with pytest.raises(InvalidAccountToken), transaction.atomic():
        consume_account_token(raw, TokenPurpose.RESET_PASSWORD)


@pytest.mark.parametrize("raw", ["", "x" * 129, "unknown-token"])
def test_unknown_or_oversized_tokens_are_rejected(raw: str) -> None:
    with pytest.raises(InvalidAccountToken), transaction.atomic():
        consume_account_token(raw, TokenPurpose.VERIFY_EMAIL)


def test_consumption_outside_a_transaction_is_a_programming_error(
    user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    raw = issue_account_token(user, TokenPurpose.VERIFY_EMAIL)
    monkeypatch.setattr(transaction.get_connection(), "in_atomic_block", False)

    with pytest.raises(RuntimeError, match=r"inside transaction\.atomic"):
        consume_account_token(raw, TokenPurpose.VERIFY_EMAIL)


def test_hash_is_deterministic() -> None:
    assert hash_token("abc") == hash_token("abc")
    assert hash_token("abc") != hash_token("abd")
