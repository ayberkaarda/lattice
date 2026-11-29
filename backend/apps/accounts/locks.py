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
consumption all follow this order. Map writers acting for a socket or a REST
request share-lock the caller's session after their user ``KEY SHARE`` lock
(:func:`share_live_session`), which is the same order.

Every such transaction runs in :func:`common.db.bounded_atomic`, opened before
the first lock: lock waits and statements are bounded and a busy row surfaces
as ``ResourceBusy`` (503 ``SERVICE_UNAVAILABLE``, retry) instead of an
unbounded wait.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from django.db import connection, transaction
from django.utils import timezone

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


def share_live_session(session_id: uuid.UUID, user_id: uuid.UUID) -> bool:
    """Share-lock the session if it is live (unrevoked, unexpired); return whether it is.

    For map writers acting for a realtime socket, which already hold a
    ``KEY SHARE`` lock on the user row (``apps.maps.locking``). Revocations
    lock the user row ``FOR UPDATE`` before they update the session, so a
    writer either commits before a revocation or waits for it and then finds
    the session revoked; the share lock also keeps the session from being
    revoked until the writer commits.
    """
    _require_transaction()
    # Reviewed, parametrised raw SQL: Django cannot express FOR SHARE.
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT 1 FROM accounts_auth_session WHERE id = %s AND user_id = %s "
            "AND revoked_at IS NULL AND expires_at > %s FOR SHARE",
            [session_id, user_id, timezone.now()],
        )
        return cursor.fetchone() is not None


def lock_active_sessions(user: User) -> list[AuthSession]:
    """Lock the user's unrevoked sessions (step 2); the user must already be locked."""
    _require_transaction()
    return list(
        AuthSession.objects.select_for_update()
        .filter(user=user, revoked_at__isnull=True)
        .order_by("id")
    )
