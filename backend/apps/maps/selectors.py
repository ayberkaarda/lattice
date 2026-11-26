"""Read-only queries of the maps app.

Every map is reached through a workspace the caller belongs to: a map of a
workspace the caller is not a member of looks exactly like one that does not
exist (``DomainNotFound``).

The only raw SQL here is the two reviewed, parametrised recursive CTEs below
(:func:`subtree` and :func:`depth_of`), scoped by ``map_id`` (the membership
locks live in :mod:`apps.maps.locking`). They walk existing data completely,
independent of the configurable admission depth, under the hard safety cap
:data:`TREE_WALK_CAP`; a deeper tree is rejected as a whole
(``LIMIT_EXCEEDED``), never processed partially.
"""

from __future__ import annotations

import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from django.db import connection, transaction
from django.db.models import (
    Count,
    F,
    IntegerField,
    OuterRef,
    QuerySet,
    Subquery,
    Value,
)
from django.db.models.functions import Coalesce
from psycopg import IsolationLevel

from apps.maps import limits, locking
from apps.maps.models import Link, Map, Node, NodeViewState
from apps.workspaces.models import Role
from apps.workspaces.permissions import Action, require
from common.exceptions import DomainNotFound

if TYPE_CHECKING:
    from collections.abc import Iterator

    from apps.accounts.models import User


def parse_id(value: str) -> uuid.UUID:
    """Parse a path id; anything that is not a UUID is simply not found."""
    try:
        return uuid.UUID(value)
    except ValueError:
        raise DomainNotFound from None


def _live_count(model: type[Node | Link]) -> Coalesce:
    rows = (
        model.objects.filter(map=OuterRef("pk"), deleted_at__isnull=True)
        .order_by()
        .values("map")
        .annotate(total=Count("*"))
        .values("total")
    )
    return Coalesce(Subquery(rows, output_field=IntegerField()), Value(0))


def with_counts(maps: QuerySet[Map]) -> QuerySet[Map]:
    """Annotate ``node_count`` and ``link_count`` (live rows only)."""
    return maps.annotate(node_count=_live_count(Node), link_count=_live_count(Link))


def maps_of_workspace(workspace_id: uuid.UUID) -> QuerySet[Map]:
    """Return the maps of a workspace with their workspace and live counts."""
    return with_counts(Map.objects.filter(workspace_id=workspace_id).select_related("workspace"))


@dataclass(frozen=True, slots=True)
class MemberMap:
    """A map (with its workspace) and the caller's role there."""

    map: Map
    role: Role


def get_map_for_member(map_id: uuid.UUID, user: User, *, counts: bool = False) -> MemberMap:
    """Return a map and the caller's role, resolved through one query.

    Raises ``DomainNotFound`` unless the caller is a member of its workspace.
    The live counts (``node_count``, ``link_count``) are only computed with
    ``counts=True``, for responses that show them: authorization never
    touches node or link rows.
    """
    maps = Map.objects.filter(pk=map_id, workspace__memberships__user=user)
    found = (
        (with_counts(maps) if counts else maps)
        .select_related("workspace")
        .annotate(member_role=F("workspace__memberships__role"))
        .first()
    )
    if found is None:
        raise DomainNotFound
    return MemberMap(map=found, role=Role(found.member_role))


@dataclass(frozen=True, slots=True)
class LiveCounts:
    """Live nodes and links of a map."""

    nodes: int
    links: int


def live_counts(map_id: uuid.UUID) -> LiveCounts:
    """Count the live nodes and links of a map (for the node and link limits)."""
    counts = (
        Map.objects.filter(pk=map_id)
        .annotate(live_nodes=_live_count(Node), live_links=_live_count(Link))
        .values_list("live_nodes", "live_links")
        .first()
    )
    if counts is None:
        raise DomainNotFound
    return LiveCounts(nodes=counts[0], links=counts[1])


# ---------------------------------------------------------------- tree


@dataclass(frozen=True, slots=True)
class SubtreeRow:
    """A node of a subtree and its distance from the subtree's root."""

    id: uuid.UUID
    depth: int


#: Hard safety cap of tree walks, above the largest configurable depth limit.
TREE_WALK_CAP = 4_096

_SUBTREE_SQL = """
WITH RECURSIVE subtree (id, depth) AS (
    SELECT n.id, 0
    FROM maps_node AS n
    WHERE n.map_id = %(map_id)s
      AND n.id = %(node_id)s
      AND (%(include_deleted)s OR n.deleted_at IS NULL)
    UNION ALL
    SELECT c.id, s.depth + 1
    FROM maps_node AS c
    JOIN subtree AS s ON c.parent_id = s.id
    WHERE c.map_id = %(map_id)s
      AND s.depth < %(max_depth)s
      AND (%(include_deleted)s OR c.deleted_at IS NULL)
)
SELECT id, depth FROM subtree
"""

_DEPTH_SQL = """
WITH RECURSIVE chain (id, parent_id, depth) AS (
    SELECT n.id, n.parent_id, 0
    FROM maps_node AS n
    WHERE n.map_id = %(map_id)s AND n.id = %(node_id)s
    UNION ALL
    SELECT p.id, p.parent_id, c.depth + 1
    FROM maps_node AS p
    JOIN chain AS c ON p.id = c.parent_id
    WHERE p.map_id = %(map_id)s AND c.depth < %(max_depth)s
)
SELECT max(depth) FROM chain
"""


def _execute(sql: str, params: dict[str, Any]) -> list[tuple[Any, ...]]:
    with connection.cursor() as cursor:
        cursor.execute(sql, params)
        return list(cursor.fetchall())


def subtree(
    map_id: uuid.UUID, node_id: uuid.UUID, *, include_deleted: bool = False
) -> list[SubtreeRow]:
    """Return ``node_id`` and every node below it, with their relative depth.

    By default only live nodes are visited, so the walk stops at deleted
    nodes; ``include_deleted=True`` walks through them (restore, preconditions
    over the whole subtree). An unknown node, a node of another map or (by
    default) a deleted node gives an empty list. The walk is complete, also
    for trees deeper than the current ``MAX_TREE_DEPTH`` (the limit may have
    been lowered); a subtree deeper than :data:`TREE_WALK_CAP` raises
    ``LimitExceeded`` so the caller's transaction changes nothing.
    """
    cap = TREE_WALK_CAP
    rows = _execute(
        _SUBTREE_SQL,
        {
            "map_id": map_id,
            "node_id": node_id,
            "include_deleted": include_deleted,
            "max_depth": cap + 1,
        },
    )
    if any(row[1] > cap for row in rows):
        raise limits.LimitExceeded(limits.MAX_TREE_DEPTH, cap)
    return [SubtreeRow(id=row[0], depth=row[1]) for row in rows]


def descendant_ids(
    map_id: uuid.UUID, node_id: uuid.UUID, *, include_deleted: bool = False
) -> set[uuid.UUID]:
    """Return the ids of ``node_id`` and all its descendants (see :func:`subtree`).

    The cycle check of a move: the new parent must not be in this set.
    """
    return {row.id for row in subtree(map_id, node_id, include_deleted=include_deleted)}


def subtree_height(map_id: uuid.UUID, node_id: uuid.UUID) -> int:
    """Return the largest depth below ``node_id`` among live nodes (0 for a leaf)."""
    return max((row.depth for row in subtree(map_id, node_id)), default=0)


def depth_of(map_id: uuid.UUID, node_id: uuid.UUID) -> int | None:
    """Return the number of ancestors of a node (the root has depth 0).

    ``None`` when the node is not a node of this map. A node is within the
    depth limit when ``depth_of(...) < max_tree_depth``. Deeper than
    :data:`TREE_WALK_CAP` raises ``LimitExceeded``.
    """
    cap = TREE_WALK_CAP
    rows = _execute(_DEPTH_SQL, {"map_id": map_id, "node_id": node_id, "max_depth": cap + 1})
    depth = rows[0][0]
    if depth is not None and depth > cap:
        raise limits.LimitExceeded(limits.MAX_TREE_DEPTH, cap)
    return None if depth is None else int(depth)


def live_siblings(
    map_id: uuid.UUID, parent_id: uuid.UUID, *, exclude: uuid.UUID | None = None
) -> list[tuple[uuid.UUID, str]]:
    """Return ``(id, position)`` of the live children of a parent, in sibling order."""
    rows = Node.objects.filter(map_id=map_id, parent_id=parent_id, deleted_at__isnull=True)
    if exclude is not None:
        rows = rows.exclude(pk=exclude)
    return list(rows.order_by("position").values_list("id", "position"))


# ---------------------------------------------------------------- snapshot


def _lock_map_row(map_id: uuid.UUID) -> None:
    list(Map.objects.select_for_update(no_key=True).filter(pk=map_id).values("pk"))


@contextmanager
def _read_transaction(*, read_only: bool) -> Iterator[bool]:
    """Open the snapshot transaction; yield whether the map row must be locked.

    Outermost: a ``REPEATABLE READ`` transaction (``READ ONLY`` if asked).
    Nested: a savepoint of the caller's transaction, whose own snapshot is
    used; under ``READ COMMITTED`` the caller must lock the map row.
    """
    if connection.in_atomic_block:
        with transaction.atomic():
            yield locking.transaction_isolation() == "read committed"
        return
    connection.ensure_connection()
    raw = connection.connection
    previous = (raw.isolation_level, raw.read_only)
    raw.isolation_level = IsolationLevel.REPEATABLE_READ
    raw.read_only = read_only
    try:
        with transaction.atomic(durable=True):
            yield False
    finally:
        if not raw.closed:
            raw.isolation_level, raw.read_only = previous


@contextmanager
def consistent_read(map_id: uuid.UUID) -> Iterator[None]:
    """Run the enclosed reads of one map against a single consistent state.

    Outside a transaction this opens a ``REPEATABLE READ, READ ONLY``
    transaction: every query inside sees one database snapshot and blocks no
    writer. Inside a caller's transaction the snapshot is the caller's: under
    ``REPEATABLE READ`` or stricter nothing is needed; under ``READ
    COMMITTED`` the map row is locked (``FOR NO KEY UPDATE``), which waits
    for a running operation and keeps further operations out until the
    caller's transaction ends, because every writer of a map's nodes and
    links holds that lock. Authorization is not included: use
    :func:`authorized_read` for requests.
    """
    with _read_transaction(read_only=True) as must_lock:
        if must_lock:
            _lock_map_row(map_id)
        yield


@contextmanager
def authorized_read(map_id: uuid.UUID, user: User, action: Action) -> Iterator[MemberMap]:
    """Authorize ``user`` for ``action`` and read the map from one consistent state.

    The read-side counterpart of ``apps.maps.services.lock_map``: inside the
    snapshot transaction the user's membership row is share-locked and the
    role checked there, so a removal or role change either committed before
    the snapshot (the request gets 404/403) or waits until the read ends;
    the read never shows content written after the caller lost access.
    Everything read inside the block (``snapshot()``, export queries) uses
    that snapshot. Waits are bounded; busy outcomes raise ``ResourceBusy``.
    """
    with (
        locking.busy_as_error(),
        _read_transaction(read_only=False) as must_lock,
    ):
        locking.apply_timeouts()
        role = locking.lock_membership_for_map(map_id, user)
        require(role, action)
        if must_lock:
            _lock_map_row(map_id)
        found = Map.objects.select_related("workspace").filter(pk=map_id).first()
        if found is None:
            raise DomainNotFound
        yield MemberMap(map=found, role=role)


@contextmanager
def authorized_workspace_read(
    workspace_id: uuid.UUID, user: User, action: Action
) -> Iterator[Role]:
    """Authorize ``user`` in a workspace and read its maps from one consistent state.

    The workspace-level counterpart of :func:`authorized_read` (map lists):
    the membership row stays share-locked until the block ends, so nothing
    committed after a removal or role change is evaluated or serialised in
    the block. Waits are bounded; busy outcomes raise ``ResourceBusy``.
    """
    with locking.busy_as_error(), _read_transaction(read_only=False):
        locking.apply_timeouts()
        role = locking.lock_membership(workspace_id, user)
        require(role, action)
        yield role


@dataclass(frozen=True, slots=True)
class Snapshot:
    """Version, settings, live nodes and live links of a map at one instant."""

    map_id: uuid.UUID
    version: int
    settings: dict[str, Any]
    nodes: list[dict[str, Any]]
    links: list[dict[str, Any]]


SNAPSHOT_NODE_FIELDS = ("id", "parent_id", "position", "text", "style", "version")
SNAPSHOT_LINK_FIELDS = ("id", "source_id", "target_id", "label", "version")


def snapshot(map_id: uuid.UUID) -> Snapshot:
    """Read a map's version, settings, live nodes and live links consistently.

    The canonical load: the returned version is exactly the operation seq
    that the nodes and links reflect. Nodes are ordered by parent and sibling
    position, links by id.
    """
    with consistent_read(map_id):
        head = Map.objects.filter(pk=map_id).values("version", "settings").first()
        if head is None:
            raise DomainNotFound
        nodes = list(
            Node.objects.filter(map_id=map_id, deleted_at__isnull=True)
            .order_by(F("parent_id").asc(nulls_first=True), "position")
            .values(*SNAPSHOT_NODE_FIELDS)
        )
        links = list(
            Link.objects.filter(map_id=map_id, deleted_at__isnull=True)
            .order_by("id")
            .values(*SNAPSHOT_LINK_FIELDS)
        )
    return Snapshot(
        map_id=map_id,
        version=head["version"],
        settings=head["settings"],
        nodes=nodes,
        links=links,
    )


# ---------------------------------------------------------------- view state


def collapsed_node_ids(map_id: uuid.UUID, user: User) -> list[uuid.UUID]:
    """Ids of the live nodes of a map the user has collapsed.

    Rows of deleted nodes are kept but ignored until the node is restored.
    """
    return list(
        NodeViewState.objects.filter(
            map_id=map_id, user=user, collapsed=True, node__deleted_at__isnull=True
        )
        .order_by("node_id")
        .values_list("node_id", flat=True)
    )
