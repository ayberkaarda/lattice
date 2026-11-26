"""Read-only queries of the accounts app."""

from __future__ import annotations

from typing import TYPE_CHECKING

from django.utils import timezone

from apps.accounts.models import AuthSession, User

if TYPE_CHECKING:
    import uuid


def find_user_by_email(email: str) -> User | None:
    """Return the user with this address (case-insensitive), active or not."""
    return User.objects.filter(email=email).first()


def find_active_user_by_email(email: str) -> User | None:
    """Return the active user with this address (case-insensitive)."""
    return User.objects.filter(email=email, is_active=True).first()


def find_active_user(user_id: uuid.UUID | str) -> User | None:
    """Return the active user with this id."""
    return User.objects.filter(id=user_id, is_active=True).first()


def find_live_session(session_id: uuid.UUID, user_id: uuid.UUID) -> AuthSession | None:
    """Return the unrevoked, unexpired session with its user in one query."""
    return (
        AuthSession.objects.select_related("user")
        .filter(
            id=session_id,
            user_id=user_id,
            revoked_at__isnull=True,
            expires_at__gt=timezone.now(),
            user__is_active=True,
        )
        .first()
    )
