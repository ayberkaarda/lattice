"""Write operations of the maps app: map lifecycle and sibling positions.

Locking rule (shared with ``apps.operations`` and ``apps.exports``; the full
global order is in :mod:`apps.maps.locking`): every transaction that changes
a map's row, nodes, links or view state runs in
:func:`apps.maps.locking.bounded_atomic` and first calls :func:`lock_map`.
That share-locks the actor's membership row and re-checks the role there
(so a removal or role change waits for the request instead of interleaving
with it), then locks the map row (``SELECT ... FOR NO KEY UPDATE``); only
then are nodes and links read or written. One lock per map serialises all
writers of that map, keeps ``Map.version`` equal to the latest operation
``seq`` and gives :func:`apps.maps.selectors.consistent_read` its
guarantee. Map creation locks the workspace row first (to count its maps),
then the membership; nothing locks a workspace or a membership after a map.

Shared content (text, style, structure, links, settings) changes only
through operations; this module writes the title, the archive flag, the root
created with a map and, for the operation engine, sibling positions.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from django.db import connection
from django.db.models import Q
from django.utils import timezone

from apps.maps import limits, locking, ordering, selectors
from apps.maps.errors import InvalidAnchor, MapArchived
from apps.maps.models import TITLE_MAX_LENGTH, Link, Map, Node, NodeViewState
from apps.realtime.revocation import RevocationReason, notify_map
from apps.workspaces.models import Role, Workspace
from apps.workspaces.permissions import Action, require
from common.exceptions import DomainNotFound, DomainValidationError

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

    from apps.accounts.models import User


@dataclass(frozen=True, slots=True)
class LockedMap:
    """A map row locked by the current transaction and the actor's current role."""

    map: Map
    role: Role


def lock_map(
    *, map_id: uuid.UUID, actor: User, action: Action, allow_archived: bool = False
) -> LockedMap:
    """Authorize the actor and lock the map: the single entry point of map writers.

    Must run inside :func:`apps.maps.locking.bounded_atomic` (or another
    transaction). Share-locks the actor's membership and checks ``action``
    against the role found there, then locks the map row. Raises
    ``DomainNotFound`` for a missing map, a non-member or an inactive user,
    ``DomainPermissionDenied`` for a role that may not perform ``action`` and
    :class:`MapArchived` for an archived map unless ``allow_archived``.
    """
    role = locking.lock_membership_for_map(map_id, actor)
    require(role, action)
    locked = Map.objects.select_for_update(no_key=True).filter(pk=map_id).first()
    if locked is None:
        raise DomainNotFound
    if locked.archived_at is not None and not allow_archived:
        raise MapArchived
    return LockedMap(map=locked, role=role)


def _lock_workspace_for_new_map(workspace_id: uuid.UUID, actor: User) -> Workspace:
    """Lock the workspace row, then share-lock the actor's membership (WRITE_MAPS)."""
    workspace = Workspace.objects.select_for_update(no_key=True).filter(pk=workspace_id).first()
    if workspace is None:
        raise DomainNotFound
    require(locking.lock_membership(workspace.pk, actor), Action.WRITE_MAPS)
    return workspace


# ---------------------------------------------------------------- maps


def create_map(*, workspace_id: uuid.UUID, actor: User, title: str) -> Map:
    """Create a map and its root node in one transaction.

    The root takes the title as its text; the map starts at version 0 with
    empty settings. Limited by ``MAX_MAPS_PER_WORKSPACE`` (archived maps
    count), checked under a lock on the workspace row.
    """
    limit = limits.current()
    with locking.bounded_atomic():
        workspace = _lock_workspace_for_new_map(workspace_id, actor)
        if Map.objects.filter(workspace=workspace).count() >= limit.max_maps_per_workspace:
            raise limits.LimitExceeded(limits.MAX_MAPS_PER_WORKSPACE, limit.max_maps_per_workspace)
        now = timezone.now()
        created = Map.objects.create(
            workspace=workspace, title=title, created_by=actor, created_at=now, updated_at=now
        )
        Node.objects.create(
            map=created,
            parent=None,
            position=ordering.FIRST_KEY,
            text=title[: limit.max_node_text_length],
            created_at=now,
            updated_at=now,
        )
    return created


def rename_map(*, map_id: uuid.UUID, actor: User, title: str) -> Map:
    """Change the title (owners and editors; not while archived)."""
    with locking.bounded_atomic():
        locked = lock_map(map_id=map_id, actor=actor, action=Action.WRITE_MAPS).map
        if locked.title != title:
            locked.title = title
            locked.updated_at = timezone.now()
            locked.save(update_fields=["title", "updated_at"])
    return locked


def archive_map(*, map_id: uuid.UUID, actor: User) -> Map:
    """Archive a map (owners): it rejects changes and loses all view state.

    Archiving an archived map changes nothing. Open sockets on the map are
    closed once the archive commits (``apps.realtime.revocation``).
    """
    with locking.bounded_atomic():
        locked = lock_map(
            map_id=map_id, actor=actor, action=Action.ARCHIVE_MAPS, allow_archived=True
        ).map
        if locked.archived_at is None:
            now = timezone.now()
            locked.archived_at = now
            locked.updated_at = now
            locked.save(update_fields=["archived_at", "updated_at"])
            NodeViewState.objects.filter(map=locked).delete()
            notify_map(locked.pk, RevocationReason.MAP_ARCHIVED)
    return locked


def unarchive_map(*, map_id: uuid.UUID, actor: User) -> Map:
    """Make an archived map editable again (owners); a live map is unchanged."""
    with locking.bounded_atomic():
        locked = lock_map(
            map_id=map_id, actor=actor, action=Action.ARCHIVE_MAPS, allow_archived=True
        ).map
        if locked.archived_at is not None:
            locked.archived_at = None
            locked.updated_at = timezone.now()
            locked.save(update_fields=["archived_at", "updated_at"])
    return locked


# ---------------------------------------------------------------- positions


@dataclass(frozen=True, slots=True)
class NodePlacement:
    """The key for a node placed under a parent, and any rebalanced sibling keys."""

    key: str
    rebalanced: dict[uuid.UUID, str] = field(default_factory=dict)


def place_node(
    *,
    map_id: uuid.UUID,
    parent_id: uuid.UUID,
    after_id: uuid.UUID | None,
    moving_id: uuid.UUID | None = None,
) -> NodePlacement:
    """Compute the key of a node inserted under ``parent_id`` right after ``after_id``.

    ``after_id`` must be a live sibling under that parent (``None`` = first
    position), else :class:`InvalidAnchor`. ``moving_id`` is the node being
    moved; it is ignored as a sibling and cannot be its own anchor. Call under
    the map lock after validating the parent; nothing is written. When the
    new key would exceed the length limit the siblings are rebalanced and
    ``rebalanced`` holds their new keys, which :func:`apply_positions` writes
    before the node itself is written.
    """
    live = Node.objects.filter(map_id=map_id, parent_id=parent_id, deleted_at__isnull=True)
    if moving_id is not None:
        live = live.exclude(pk=moving_id)
    keys = live.order_by("position").values_list("position", flat=True)
    if after_id is None:
        lower = None
        upper = keys.first()
    else:
        lower = live.filter(pk=after_id).values_list("position", flat=True).first()
        if lower is None:
            raise InvalidAnchor
        upper = keys.filter(position__gt=lower).first()
    try:
        return NodePlacement(key=ordering.key_between(lower, upper))
    except ordering.KeyTooLongError:
        pass
    # Rare: the gap is exhausted, so the whole sibling list is rebalanced.
    siblings = selectors.live_siblings(map_id, parent_id, exclude=moving_id)
    index = 0 if lower is None else [key for _, key in siblings].index(lower) + 1
    placement = ordering.place([key for _, key in siblings], index)
    rebalanced = {sid: key for (sid, _), key in zip(siblings, placement.rebalanced, strict=False)}
    return NodePlacement(key=placement.key, rebalanced=rebalanced)


def apply_positions(
    *, map_id: uuid.UUID, parent_id: uuid.UUID, positions: Mapping[uuid.UUID, str]
) -> None:
    """Write new keys for live children of one parent without transient collisions.

    ``positions`` may name any live children of ``parent_id`` (for a move
    within the same parent, include the moved node with its new key). Only
    ``position`` is written; versions and stamps are the caller's. Call under
    the map lock.
    """
    if not positions:
        return
    # Only the named rows and rows holding a target key can collide; other
    # siblings are not read. Two phases (temporary keys) need the full list.
    nearby = Node.objects.filter(
        Q(pk__in=list(positions)) | Q(position__in=list(positions.values())),
        map_id=map_id,
        parent_id=parent_id,
        deleted_at__isnull=True,
    )
    phases = ordering.rewrite_phases(dict(nearby.values_list("id", "position")), positions)
    if len(phases) > 1:
        current = dict(selectors.live_siblings(map_id, parent_id))
        phases = ordering.rewrite_phases(current, positions)
    for phase in phases:
        Node.objects.bulk_update(
            [Node(pk=node_id, position=key) for node_id, key in phase.items()], ["position"]
        )


# ---------------------------------------------------------------- copies

COPY_SUFFIX = " (copy)"
BULK_BATCH_SIZE = 1_000


@dataclass(frozen=True, slots=True)
class MapContent:
    """The shared content of a map: settings, one node tree and links.

    ``nodes`` are mappings with ``id``, ``parent_id`` (``None`` for the root),
    ``position``, ``text`` and ``style``; ``links`` are mappings with
    ``source_id``, ``target_id`` and ``label`` (a snapshot's rows fit). The
    ids only relate rows of the content to each other: written rows get
    fresh ids.
    """

    settings: Mapping[str, Any]
    nodes: Sequence[Mapping[str, Any]]
    links: Sequence[Mapping[str, Any]] = ()


def _tree(nodes: Sequence[Mapping[str, Any]]) -> list[tuple[Mapping[str, Any], int]]:
    """Return the nodes reachable from the single root with their depth, parents first.

    Breadth-first with an explicit queue (no recursion), so parents are
    always written before their children.
    """
    children: dict[uuid.UUID | None, list[Mapping[str, Any]]] = {}
    for node in nodes:
        children.setdefault(node["parent_id"], []).append(node)
    roots = children.get(None, [])
    if len(roots) != 1:
        msg = "A map needs exactly one root."
        raise DomainValidationError(msg)
    ordered: list[tuple[Mapping[str, Any], int]] = [(roots[0], 0)]
    index = 0
    while index < len(ordered):
        node, depth = ordered[index]
        index += 1
        ordered.extend((child, depth + 1) for child in children.get(node["id"], []))
    return ordered


def copy_title(title: str) -> str:
    """Return the default title of a copy, within the title length limit."""
    return title[: TITLE_MAX_LENGTH - len(COPY_SUFFIX)].rstrip() + COPY_SUFFIX


def create_map_from_content(
    *,
    workspace_id: uuid.UUID,
    actor: User,
    title: str,
    content: MapContent,
    also_require: Sequence[uuid.UUID] = (),
) -> Map:
    """Create a map holding ``content`` in one transaction.

    The new map starts like a fresh one: version 0, an empty operation log,
    every node and link at version 1 with all last-writer stamps 0 and new
    UUIDv7 ids; sibling keys and settings are kept. Nothing else (view
    state, tombstones, history) is written. Limited by the node, link and
    depth limits and by ``MAX_MAPS_PER_WORKSPACE`` (checked under a lock on
    the workspace row, as for :func:`create_map`). ``also_require`` names
    further workspaces where the actor must currently be allowed to write
    maps (the source of a duplicate).
    """
    limit = limits.current()
    ordered = _tree(content.nodes)
    if len(ordered) > limit.max_nodes_per_map:
        raise limits.LimitExceeded(limits.MAX_NODES_PER_MAP, limit.max_nodes_per_map)
    if max(depth for _, depth in ordered) >= limit.max_tree_depth:
        raise limits.LimitExceeded(limits.MAX_TREE_DEPTH, limit.max_tree_depth)
    new_ids = {node["id"]: uuid.uuid7() for node, _ in ordered}
    links = [
        link
        for link in content.links
        if link["source_id"] in new_ids and link["target_id"] in new_ids
    ]
    if len(links) > limit.max_links_per_map:
        raise limits.LimitExceeded(limits.MAX_LINKS_PER_MAP, limit.max_links_per_map)
    with locking.bounded_atomic():
        workspace = _lock_workspace_for_new_map(workspace_id, actor)
        for other in sorted(set(also_require) - {workspace.pk}):
            require(locking.lock_membership(other, actor), Action.WRITE_MAPS)
        if Map.objects.filter(workspace=workspace).count() >= limit.max_maps_per_workspace:
            raise limits.LimitExceeded(limits.MAX_MAPS_PER_WORKSPACE, limit.max_maps_per_workspace)
        now = timezone.now()
        created = Map.objects.create(
            workspace=workspace,
            title=title,
            settings=dict(content.settings),
            created_by=actor,
            created_at=now,
            updated_at=now,
        )
        Node.objects.bulk_create(
            [
                Node(
                    id=new_ids[node["id"]],
                    map=created,
                    parent_id=None if node["parent_id"] is None else new_ids[node["parent_id"]],
                    position=node["position"],
                    text=node["text"],
                    style=dict(node["style"]),
                    created_at=now,
                    updated_at=now,
                )
                for node, _ in ordered
            ],
            batch_size=BULK_BATCH_SIZE,
        )
        Link.objects.bulk_create(
            [
                Link(
                    id=uuid.uuid7(),
                    map=created,
                    source_id=new_ids[link["source_id"]],
                    target_id=new_ids[link["target_id"]],
                    label=link["label"],
                    created_at=now,
                    updated_at=now,
                )
                for link in links
            ],
            batch_size=BULK_BATCH_SIZE,
        )
    return created


def duplicate_map(
    *,
    map_id: uuid.UUID,
    actor: User,
    workspace_id: uuid.UUID | None = None,
    title: str | None = None,
) -> Map:
    """Copy the live content of a map into a new map (owners and editors).

    The source is read from one consistent snapshot (``REPEATABLE READ``,
    blocking no writer of the source), then the copy is written in its own
    transaction by :func:`create_map_from_content`, which re-checks the
    actor's role in both the source and the destination workspace under the
    destination's lock. Only live nodes and links are copied; view state is
    not. ``workspace_id`` defaults to the source's workspace and ``title``
    to the source title with a copy suffix. Archived maps may be copied; the
    copy is active.

    Inside a caller's transaction the source membership share would outlive
    the read and precede the destination workspace lock, reversing the lock
    order; so there every involved workspace is locked first, in primary-key
    order (kind 4 in :mod:`apps.maps.locking`).
    """
    if connection.in_atomic_block:
        source_workspace = (
            Map.objects.filter(pk=map_id).values_list("workspace_id", flat=True).first()
        )
        if source_workspace is None:
            raise DomainNotFound
        with locking.busy_as_error():
            locking.apply_timeouts()
            locking.lock_workspaces({source_workspace, workspace_id or source_workspace})
    with selectors.authorized_read(map_id, actor, Action.WRITE_MAPS) as source:
        snap = selectors.snapshot(map_id)
    return create_map_from_content(
        workspace_id=workspace_id or source.map.workspace_id,
        actor=actor,
        title=title or copy_title(source.map.title),
        content=MapContent(settings=snap.settings, nodes=snap.nodes, links=snap.links),
        also_require=(source.map.workspace_id,),
    )
