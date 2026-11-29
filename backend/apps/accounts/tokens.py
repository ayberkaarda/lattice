"""Purpose-bound, single-use account tokens (email verification, password reset).

A token is 256 random bits, sent to the user once and stored only as its
SHA-256 hash. It is accepted only by the endpoint of its purpose, only once,
only before it expires and only while the user's address still equals the
address it was issued for.
"""

from __future__ import annotations

import hashlib
import secrets
from datetime import timedelta
from typing import TYPE_CHECKING

from django.db import transaction
from django.utils import timezone

from apps.accounts.locks import lock_user
from apps.accounts.models import AccountToken, TokenPurpose, User
from common.db import bounded_atomic
from common.exceptions import DomainValidationError, Reason

if TYPE_CHECKING:
    from datetime import datetime

TOKEN_BYTES = 32
# token_urlsafe(32) yields 43 characters; anything far longer is not ours.
MAX_RAW_TOKEN_LENGTH = 128
TOKEN_LIFETIMES: dict[TokenPurpose, timedelta] = {
    TokenPurpose.VERIFY_EMAIL: timedelta(hours=24),
    TokenPurpose.RESET_PASSWORD: timedelta(hours=1),
}


class InvalidAccountToken(DomainValidationError):
    """The token is unknown, of another purpose, used, revoked or expired."""

    default_reason = Reason.INVALID_TOKEN
    default_detail = "The link is invalid or has expired."


def hash_token(raw: str) -> bytes:
    """Return the stored form of a raw token."""
    return hashlib.sha256(raw.encode()).digest()


def revoke_account_tokens(user: User, purpose: TokenPurpose, *, now: datetime) -> int:
    """Invalidate every open token of ``purpose`` for ``user``; return how many."""
    return AccountToken.objects.filter(
        user=user, purpose=purpose, used_at__isnull=True, revoked_at__isnull=True
    ).update(revoked_at=now)


def issue_account_token(user: User, purpose: TokenPurpose) -> str:
    """Create a token of ``purpose`` for ``user`` and return its raw value.

    Older open tokens of the same purpose stop working.
    """
    raw = secrets.token_urlsafe(TOKEN_BYTES)
    with bounded_atomic():
        # Lock order: user first, so concurrent issuers and password changes serialise.
        if lock_user(user.pk) is None:
            raise User.DoesNotExist
        now = timezone.now()
        revoke_account_tokens(user, purpose, now=now)
        AccountToken.objects.create(
            user=user,
            purpose=purpose,
            token_hash=hash_token(raw),
            email=user.email,
            created_at=now,
            expires_at=now + TOKEN_LIFETIMES[purpose],
        )
    return raw


def lock_token_owner(raw: str, purpose: TokenPurpose) -> User:
    """Lock and return the user a token of ``purpose`` belongs to (lock order step 1).

    Only identifies the owner; validity is checked by :func:`consume_account_token`.
    """
    if not raw or len(raw) > MAX_RAW_TOKEN_LENGTH:
        raise InvalidAccountToken
    owner_id = (
        AccountToken.objects.filter(token_hash=hash_token(raw), purpose=purpose)
        .values_list("user_id", flat=True)
        .first()
    )
    owner = lock_user(owner_id) if owner_id is not None else None
    if owner is None:
        raise InvalidAccountToken
    return owner


def consume_account_token(raw: str, purpose: TokenPurpose) -> User:
    """Mark the token as used and return its (locked) user.

    Must run inside the caller's transaction so that the consumption and the
    action it authorises commit or roll back together. Locks the user row
    before the token row (``apps.accounts.locks``).
    """
    if not transaction.get_connection().in_atomic_block:
        msg = "consume_account_token() must run inside transaction.atomic()"
        raise RuntimeError(msg)
    owner = lock_token_owner(raw, purpose)
    token = (
        AccountToken.objects.select_for_update()
        .filter(token_hash=hash_token(raw), purpose=purpose, user=owner)
        .first()
    )
    now = timezone.now()
    if (
        token is None
        or token.used_at is not None
        or token.revoked_at is not None
        or token.expires_at <= now
        or not owner.is_active
        or token.email.casefold() != owner.email.casefold()
    ):
        raise InvalidAccountToken
    token.used_at = now
    token.save(update_fields=["used_at"])
    return owner
