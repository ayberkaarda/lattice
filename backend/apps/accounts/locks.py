"""Row-lock order shared by every account write.

Every transaction that changes credentials, sessions or account tokens takes
its locks in one global order:

1. the ``User`` row (``SELECT ... FOR UPDATE``),
2. then ``AuthSession`` rows of that user,
3. then ``AccountToken`` rows of that user.

The user lock comes first even where only a session or token is written,
because inserting a row that references the user takes a ``KEY SHARE`` lock
on it at commit (Django creates deferred foreign keys); taking the user lock up
front turns what would be a deadlock with a password change into a plain wait.
Login, refresh, logout, password change and reset, and token issue and
consumption all follow this order.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from django.db import transaction

from apps.accounts.models import AuthSession, User

if TYPE_CHECKING:
    import uuid


def _require_transaction() -> None:
    if not transaction.get_connection().in_atomic_block:
        msg = "row locks must be taken inside transaction.atomic()"
        raise RuntimeError(msg)


def lock_user(user_id: uuid.UUID | str) -> User | None:
    """Lock and return the user row (step 1), or ``None`` if it does not exist."""
    _require_transaction()
    return User.objects.select_for_update().filter(pk=user_id).first()


def lock_active_sessions(user: User) -> list[AuthSession]:
    """Lock the user's unrevoked sessions (step 2); the user must already be locked."""
    _require_transaction()
    return list(
        AuthSession.objects.select_for_update()
        .filter(user=user, revoked_at__isnull=True)
        .order_by("id")
    )
