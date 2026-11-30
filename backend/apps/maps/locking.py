"""Lock order, authorization locks and bounded waits for maps (specification 2.3, 4.1).

Global lock order (every transaction takes the locks it needs in this order
and never goes back up the list)::

    accounts:   user -> auth session -> account token      (accounts services)
    workspace:  workspace -> invitation -> membership       (workspaces services)
    map:        map row -> nodes / links / view state / operations
    deactivate: member workspaces (primary-key order) -> user  (accounts services)

Workspace-level locks always come before map-level locks. Map writers and
authorized map readers take a **shared** lock on the actor's own membership
row (``FOR SHARE``) and a key-share lock on the actor's user row
(``FOR KEY SHARE``), re-check the role and ``is_active`` there, then lock the
map row. A removal or role change locks that membership row exclusively and
account deactivation locks the user row exclusively (``FOR UPDATE``), so
either waits for authorized requests in flight, and requests that start later
wait for it and then see the committed change (PostgreSQL re-checks the
query against the newest version of every row it locks). Without the user
lock a request could pass the ``is_active`` check on a row version that a
concurrent deactivation had already replaced. Workspace deletion locks the
workspace, then every membership, then every map (each in primary-key order)
before deleting anything.

Who takes which locks (and nothing else):

1. *Exclusive workspace transactions* (rename, delete, invite, accept, role
   change, removal, leave) lock rows of exactly one workspace W, its
   workspace row first, then invitations and memberships of W. Only deletion
   also locks map rows, all of W's maps, after all of W's memberships.
2. *Map writers and authorized readers* hold no workspace lock: one
   membership share in the map's workspace, then at most that one map row,
   then content rows of that map only. A writer acting for a realtime socket
   also share-locks that socket's ``AuthSession`` row right after the map row
   (``apps.accounts.locks.share_live_session``); it already holds the user
   ``KEY SHARE`` lock, so this follows the accounts order (user -> session).
   Session revocations lock the user row ``FOR UPDATE`` before the session
   and never lock memberships or maps, so they only wait for such a writer
   (or it waits for them and then finds the session revoked).
3. *Map creation and the copy step of a duplicate* lock one destination
   workspace row (``FOR NO KEY UPDATE``), then membership shares (destination,
   then other workspaces in primary-key order), then insert new rows only.
4. *Duplicate inside a caller's transaction* first locks every workspace it
   involves (``FOR NO KEY UPDATE``, primary-key order), then proceeds as 2
   and 3. Its caller must not hold membership or map locks before calling
   it (only workspace locks, in primary-key order).

Why no cycle can form: a membership share is blocked only by kind 1, and a
kind-1 transaction never waits for a lock held by a share holder other than
that share itself: deletion takes every membership of W before any map of
W, so no share holder of W can be waiting for a map lock deletion holds.
Kind-2 transactions hold one map row and never wait for a workspace or
membership after it. Kind 3 holds one workspace row; the only locks it then
waits for are membership shares, blocked only by a kind-1 transaction on
another workspace, which never waits for the destination row of kind 3
(it locks rows of its own workspace only, after its own workspace row,
which kind 3 does not hold). Opposing cross-workspace copies (W1 -> W2 and
W2 -> W1) hold different workspace rows and wait only for shares, which
are compatible. Kind 4 takes every workspace lock before any membership or
map lock, which is the global order. Map writers and readers lock user rows only
with ``FOR KEY SHARE`` (explicitly with the membership share, and through
foreign-key checks at commit), and accounts transactions, which lock user
rows exclusively, never lock memberships or maps, so they never wait for a
map request.
Every map writer runs in :func:`bounded_atomic` (``common.db``, re-exported
here, and shared with the accounts and workspaces services): ``lock_timeout``
and ``statement_timeout`` are set for the transaction, and lock timeouts,
cancelled statements, deadlocks and serialization failures surface as
:class:`ResourceBusy` (503 ``SERVICE_UNAVAILABLE``, retry), never as a 500.

The membership queries and the isolation query below are reviewed, parametrised raw SQL: Django
cannot express ``FOR SHARE``.
"""

from __future__ import annotations

__all__ = [
    "BUSY_ERRORS",
    "ResourceBusy",
    "apply_timeouts",
    "bounded_atomic",
    "busy_as_error",
    "lock_membership",
    "lock_membership_for_map",
    "lock_workspaces",
    "transaction_isolation",
]

from typing import TYPE_CHECKING

from django.db import connection

from apps.workspaces.models import Role, Workspace
from common.db import BUSY_ERRORS, ResourceBusy, apply_timeouts, bounded_atomic, busy_as_error
from common.exceptions import DomainNotFound

if TYPE_CHECKING:
    import uuid
    from collections.abc import Iterable

    from apps.accounts.models import User

_MAP_MEMBER_SQL = """
SELECT m.role
FROM workspaces_membership AS m
JOIN maps_map AS p ON p.workspace_id = m.workspace_id
JOIN accounts_user AS u ON u.id = m.user_id
WHERE p.id = %(map_id)s AND m.user_id = %(user_id)s AND u.is_active
FOR SHARE OF m FOR KEY SHARE OF u
"""

_WORKSPACE_MEMBER_SQL = """
SELECT m.role
FROM workspaces_membership AS m
JOIN accounts_user AS u ON u.id = m.user_id
WHERE m.workspace_id = %(workspace_id)s AND m.user_id = %(user_id)s AND u.is_active
FOR SHARE OF m FOR KEY SHARE OF u
"""


def _role(sql: str, params: dict[str, uuid.UUID]) -> Role:
    with connection.cursor() as cursor:
        cursor.execute(sql, params)
        row = cursor.fetchone()
    if row is None:
        raise DomainNotFound
    return Role(row[0])


def lock_membership_for_map(map_id: uuid.UUID, user: User) -> Role:
    """Share-lock the user's membership in the map's workspace and return the role.

    Raises ``DomainNotFound`` for a missing map, a non-member or an inactive
    user. Must run inside a transaction; the lock lasts until it ends.
    """
    return _role(_MAP_MEMBER_SQL, {"map_id": map_id, "user_id": user.pk})


def lock_membership(workspace_id: uuid.UUID, user: User) -> Role:
    """Share-lock the user's membership in a workspace and return the role (or 404)."""
    return _role(_WORKSPACE_MEMBER_SQL, {"workspace_id": workspace_id, "user_id": user.pk})


def transaction_isolation() -> str:
    """Return the isolation level of the current transaction (e.g. ``read committed``)."""
    with connection.cursor() as cursor:
        cursor.execute("SELECT current_setting('transaction_isolation')")
        row = cursor.fetchone()
    return "" if row is None else str(row[0])


def lock_workspaces(workspace_ids: Iterable[uuid.UUID]) -> None:
    """Lock workspace rows (``FOR NO KEY UPDATE``) in primary-key order (or 404).

    For multi-workspace work inside a caller's transaction: taking every
    workspace lock first keeps the global order (workspace before membership
    and map locks).
    """
    wanted = sorted(set(workspace_ids))
    found = list(
        Workspace.objects.select_for_update(no_key=True)
        .filter(pk__in=wanted)
        .order_by("pk")
        .values_list("pk", flat=True)
    )
    if found != wanted:
        raise DomainNotFound
