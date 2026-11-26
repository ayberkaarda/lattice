"""Apply one operation to a locked map: one handler per kind (specification 4.4).

Every handler runs under the map lock inside the operation's transaction. It
validates the payload against the current rows (same map, liveness, cycles,
depth, limits, root immutability, per-field concurrency), reads the
**preimage** of every field it changes before writing, writes the rows and
returns the canonical result. The caller (``services``) inserts the
operation row and bumps ``Map.version``; :mod:`apps.operations.inverter`
builds the inverse from the preimage.

Two modes share the handlers:

* a normal operation sets the last-writer stamp of every field it writes to
  its own ``seq``;
* a stored inverse applied by undo or redo (``Context.restore`` is set)
  reinstates the stamps recorded for the operation it reverses, re-inserts
  nodes after their recorded anchor only while that anchor is still a live
  sibling (otherwise first), and replaces the ``last_seq`` precondition of a
  delete by ownership: it may delete exactly the rows the reversed operation
  brought to life, whose recorded stamps the service compared first. So
  consecutive undos of one actor's edits apply while another actor's newer
  or restored work is never deleted (specification 2.3, 4.5). Content limits
  apply to new input only; count and depth limits also bind restores.

Every write raises the ``version`` of each changed node or link by exactly
one and sets its ``last_seq`` to the operation's ``seq``.
"""

from __future__ import annotations

import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Final

from django.conf import settings
from django.db import IntegrityError, transaction
from django.db.models import F, Q
from django.utils import timezone

from apps.maps import limits, selectors
from apps.maps import services as map_services
from apps.maps.errors import InvalidAnchor, NodeDeleted
from apps.maps.models import Link, Map, Node
from apps.operations import stamps
from apps.operations.errors import (
    Cycle,
    ParentDeleted,
    RootImmutable,
    StaleTarget,
    SubtreeChanged,
    VersionConflict,
)
from apps.operations.models import Operation
from apps.operations.schemas import (
    ContractModel,
    LinkCreatePayload,
    LinkCreateResult,
    LinkDeletePayload,
    LinkDeleteResult,
    LinkRestorePayload,
    LinkRestoreResult,
    LinkState,
    LinkUpdateInversePayload,
    LinkUpdatePayload,
    LinkUpdateResult,
    MapUpdateSettingsPayload,
    MapUpdateSettingsResult,
    NodeCreatePayload,
    NodeCreateResult,
    NodeDeletePayload,
    NodeDeleteResult,
    NodeMovePayload,
    NodeMoveResult,
    NodePlacement,
    NodeRestorePayload,
    NodeRestoreResult,
    NodeState,
    NodeUpdateStylePayload,
    NodeUpdateStyleResult,
    NodeUpdateTextInversePayload,
    NodeUpdateTextPayload,
    NodeUpdateTextResult,
    Style,
    encoded_size,
)
from common.exceptions import DomainNotFound, DomainValidationError

if TYPE_CHECKING:
    from datetime import datetime

    from django.db.models import QuerySet

__all__ = ["HANDLERS", "Applied", "Context", "Preimage", "apply", "link_state", "node_state"]


# ---------------------------------------------------------------- context


@dataclass
class Context:
    """The locked map and the operation being applied.

    ``restore`` is ``None`` for a normal operation. For a stored inverse
    applied by undo or redo it maps stamp keys to the stamps to reinstate.
    :meth:`stamp` records the preimage stamp of every field written.

    ``owned`` is set when the inverse is a subtree delete: the rows the
    reversed operation brought to life (a created node, or the nodes and
    links a restore revived). Such a delete may remove exactly those rows.
    """

    map: Map
    seq: int
    now: datetime
    restore: Mapping[str, int] | None = None
    owned: Owned | None = None
    before: dict[str, int] = field(default_factory=dict)
    after: dict[str, int] = field(default_factory=dict)

    @property
    def inverse(self) -> bool:
        """Whether a stored inverse is being applied (undo or redo)."""
        return self.restore is not None

    @property
    def map_id(self) -> uuid.UUID:
        """The id of the locked map."""
        return self.map.pk

    def vouch(self, key: str, current: int) -> None:
        """Record that this operation relies on ``key`` keeping ``current``.

        Used for rows a restore revives without writing their fields: undoing
        the restore later requires them unchanged (``FIELD_CHANGED``).
        """
        self.before[key] = current
        self.after[key] = current

    def stamp(self, key: str, previous: int) -> int:
        """Record ``previous`` as the preimage stamp of ``key``; return the stamp to write."""
        self.before[key] = previous
        new = self.seq
        if self.restore is not None and key in self.restore:
            new = self.restore[key]
        self.after[key] = new
        return new


@dataclass(frozen=True, slots=True)
class Owned:
    """Rows an inverse subtree delete is entitled to remove (specification 4.5)."""

    nodes: frozenset[uuid.UUID]
    links: frozenset[uuid.UUID]


@dataclass(frozen=True, slots=True)
class Preimage:
    """Previous values (``values``) and stamps of every field an operation changed."""

    seq: int
    values: dict[str, Any]
    before: dict[str, int]
    after: dict[str, int]

    def to_json(self) -> dict[str, Any]:
        """Return the form stored in ``Operation.preimage``."""
        return {"values": self.values, "stamps": {"before": self.before, "after": self.after}}


@dataclass(frozen=True, slots=True)
class Applied:
    """What a handler returns: the canonical result and the preimage."""

    result: ContractModel
    preimage: Preimage


# ---------------------------------------------------------------- states


def node_state(node: Node) -> NodeState:
    """Return the contract state of a node row."""
    return NodeState(
        id=node.pk,
        parent_id=node.parent_id,
        position=node.position,
        text=node.text,
        style=node.style,
        version=node.version,
    )


def link_state(link: Link) -> LinkState:
    """Return the contract state of a link row."""
    return LinkState(
        id=link.pk,
        source_id=link.source_id,
        target_id=link.target_id,
        label=link.label,
        version=link.version,
    )


# ---------------------------------------------------------------- shared checks

_ID_TAKEN: Final = "The id is not available."
#: Every style key the contract allows. Inverse deletes guard all of them, a
#: key that is absent counting as stamp 0, so a key another actor adds later
#: is a change like any other (and their own undo of it restores the 0).
STYLE_KEYS: Final = tuple(sorted(Style.__required_keys__ | Style.__optional_keys__))
_BASE_AHEAD: Final = "base_seq is ahead of the map version."
_PRIMARY_KEYS: Final = frozenset({"maps_node_pkey", "maps_link_pkey"})
_SELF_LINK: Final = "A link cannot connect a node to itself."
_PAIR_TAKEN: Final = "A live link already connects these nodes."


def _node(ctx: Context, node_id: uuid.UUID) -> Node:
    """Return a node of this map (live or not); 404 for anything else."""
    node = Node.objects.filter(map_id=ctx.map_id, pk=node_id).first()
    if node is None:
        raise DomainNotFound
    return node


def _live_node(ctx: Context, node_id: uuid.UUID) -> Node:
    node = _node(ctx, node_id)
    if node.deleted_at is not None:
        raise NodeDeleted
    return node


def _require_live_parent(ctx: Context, parent_id: uuid.UUID) -> None:
    deleted = list(
        Node.objects.filter(map_id=ctx.map_id, pk=parent_id).values_list("deleted_at", flat=True)
    )
    if not deleted:
        raise DomainNotFound
    if deleted[0] is not None:
        raise ParentDeleted


def _live_link(ctx: Context, link_id: uuid.UUID) -> Link:
    """Return a live link of this map; a missing or deleted link is not found."""
    link = Link.objects.filter(map_id=ctx.map_id, pk=link_id, deleted_at__isnull=True).first()
    if link is None:
        raise DomainNotFound
    return link


def _require_new_id(model: type[Node | Link], row_id: uuid.UUID) -> None:
    """Reject a client-chosen id that is outside the freshness window or taken.

    Every reason gets the same INVALID_PAYLOAD answer. Ids older than the
    window (or too far ahead) are refused before any lookup, so occupancy of
    an old id is not observable. Documented residual risk: for an id minted
    within the window (default 24 h) that the caller already knows, for
    example a node a recently removed member saw, occupancy in any map is
    observable; an unknown fresh UUIDv7 cannot feasibly be guessed. A create
    that was never accepted must be resubmitted with a newly minted id once
    the window has passed; an accepted one still replays idempotently.
    """
    created_ms = row_id.int >> 80
    now_ms = int(timezone.now().timestamp() * 1000)
    oldest = now_ms - int(settings.LATTICE_OPERATION_ID_MAX_AGE_SECONDS) * 1000
    newest = now_ms + int(settings.LATTICE_OPERATION_ID_MAX_AHEAD_SECONDS) * 1000
    if not oldest <= created_ms <= newest or model.objects.filter(pk=row_id).exists():
        raise DomainValidationError(_ID_TAKEN)


def _insert[M: (Node, Link)](model: type[M], **fields: Any) -> M:  # noqa: ANN401
    """Insert a row with a client-chosen id; a concurrent insert of that id is taken."""
    try:
        with transaction.atomic():
            return model.objects.create(**fields)
    except IntegrityError as error:
        diag = getattr(error.__cause__, "diag", None)
        if getattr(diag, "constraint_name", None) in _PRIMARY_KEYS:
            raise DomainValidationError(_ID_TAKEN) from None
        raise


def _check_text(ctx: Context, text: str) -> None:
    if ctx.inverse:
        return
    maximum = limits.current().max_node_text_length
    if len(text) > maximum:
        raise limits.LimitExceeded(limits.MAX_NODE_TEXT_LENGTH, maximum)


def _check_label(ctx: Context, label: str | None) -> None:
    if ctx.inverse:
        return
    maximum = limits.current().max_link_label_length
    if label is not None and len(label) > maximum:
        raise limits.LimitExceeded(limits.MAX_LINK_LABEL_LENGTH, maximum)


def _check_style(ctx: Context, style: Mapping[str, object]) -> None:
    if ctx.inverse:
        return
    maximum = limits.current().max_style_bytes
    if encoded_size(style) > maximum:
        raise limits.LimitExceeded(limits.MAX_STYLE_BYTES, maximum)


def _check_depth(ctx: Context, parent_id: uuid.UUID, height: int) -> None:
    """Reject a subtree of ``height`` under ``parent_id`` that would exceed the depth limit."""
    maximum = limits.current().max_tree_depth
    depth = selectors.depth_of(ctx.map_id, parent_id)
    if depth is None or depth + 1 + height >= maximum:
        raise limits.LimitExceeded(limits.MAX_TREE_DEPTH, maximum)


def _check_node_count(ctx: Context, added: int) -> None:
    maximum = limits.current().max_nodes_per_map
    if selectors.live_counts(ctx.map_id).nodes + added > maximum:
        raise limits.LimitExceeded(limits.MAX_NODES_PER_MAP, maximum)


def _check_link_count(ctx: Context, added: int) -> None:
    maximum = limits.current().max_links_per_map
    if selectors.live_counts(ctx.map_id).links + added > maximum:
        raise limits.LimitExceeded(limits.MAX_LINKS_PER_MAP, maximum)


def _merge(document: Mapping[str, Any], patch: Mapping[str, Any]) -> dict[str, Any]:
    """RFC 7396 merge of a flat patch: ``None`` removes the key."""
    merged = dict(document)
    for key, value in patch.items():
        if value is None:
            merged.pop(key, None)
        else:
            merged[key] = value
    return merged


def _bump(ctx: Context) -> dict[str, Any]:
    """Field updates every changed row gets: version + 1, last_seq, updated_at."""
    return {"version": F("version") + 1, "last_seq": ctx.seq, "updated_at": ctx.now}


# ---------------------------------------------------------------- positions


def _anchor_before(ctx: Context, parent_id: uuid.UUID, position: str) -> uuid.UUID | None:
    """Return the live sibling right before ``position`` under ``parent_id`` (``None``: first)."""
    return (
        Node.objects.filter(
            map_id=ctx.map_id, parent_id=parent_id, deleted_at__isnull=True, position__lt=position
        )
        .order_by("-position")
        .values_list("id", flat=True)
        .first()
    )


def _place(
    ctx: Context,
    parent_id: uuid.UUID,
    after_id: uuid.UUID | None,
    moving_id: uuid.UUID | None = None,
) -> map_services.NodePlacement:
    """Generate a key; an inverse falls back to the first position (specification 2.3)."""
    try:
        return map_services.place_node(
            map_id=ctx.map_id, parent_id=parent_id, after_id=after_id, moving_id=moving_id
        )
    except InvalidAnchor:
        if not ctx.inverse or after_id is None:
            raise
    return map_services.place_node(
        map_id=ctx.map_id, parent_id=parent_id, after_id=None, moving_id=moving_id
    )


def _write_positions(
    ctx: Context,
    parent_id: uuid.UUID,
    rebalanced: Mapping[uuid.UUID, str],
    extra: Mapping[uuid.UUID, str] | None = None,
) -> list[NodePlacement]:
    """Write rebalanced sibling keys (and ``extra``), bump the siblings, describe them."""
    positions = {**rebalanced, **(extra or {})}
    if positions:
        map_services.apply_positions(map_id=ctx.map_id, parent_id=parent_id, positions=positions)
    if not rebalanced:
        return []
    Node.objects.filter(map_id=ctx.map_id, pk__in=list(rebalanced)).update(**_bump(ctx))
    versions = dict(
        Node.objects.filter(map_id=ctx.map_id, pk__in=list(rebalanced)).values_list("id", "version")
    )
    return [
        NodePlacement(node_id=node_id, position=key, version=versions[node_id])
        for node_id, key in sorted(rebalanced.items(), key=lambda item: item[1])
    ]


# ---------------------------------------------------------------- node handlers


def _create_node(ctx: Context, payload: NodeCreatePayload) -> Applied:
    _require_new_id(Node, payload.node_id)
    _require_live_parent(ctx, payload.parent_id)
    _check_text(ctx, payload.text)
    _check_style(ctx, payload.style)
    _check_depth(ctx, payload.parent_id, 0)
    _check_node_count(ctx, 1)
    placement = _place(ctx, payload.parent_id, payload.after_id)
    rebalanced = _write_positions(ctx, payload.parent_id, placement.rebalanced)
    node_id = payload.node_id
    style = dict(payload.style)
    node = _insert(
        Node,
        id=node_id,
        map_id=ctx.map_id,
        parent_id=payload.parent_id,
        position=placement.key,
        text=payload.text,
        style=style,
        version=1,
        created_seq=ctx.seq,
        text_seq=ctx.stamp(stamps.node_text(node_id), 0),
        style_seqs={key: ctx.stamp(stamps.node_style(node_id, key), 0) for key in style},
        struct_seq=ctx.stamp(stamps.node_struct(node_id), 0),
        last_seq=ctx.seq,
        created_at=ctx.now,
        updated_at=ctx.now,
    )
    for key in STYLE_KEYS:
        if key not in style:
            ctx.vouch(stamps.node_style(node_id, key), 0)
    return _applied(ctx, NodeCreateResult(node=node_state(node), rebalanced=rebalanced), {})


def _update_text(
    ctx: Context, payload: NodeUpdateTextPayload | NodeUpdateTextInversePayload
) -> Applied:
    node = _live_node(ctx, payload.node_id)
    if isinstance(payload, NodeUpdateTextPayload) and payload.prev_version != node.version:
        raise VersionConflict(node_state(node).model_dump(mode="json"))
    _check_text(ctx, payload.text)
    values = {"text": node.text}
    node.text = payload.text
    node.text_seq = ctx.stamp(stamps.node_text(node.pk), node.text_seq)
    node.version += 1
    node.last_seq = ctx.seq
    node.updated_at = ctx.now
    node.save(update_fields=["text", "text_seq", "version", "last_seq", "updated_at"])
    return _applied(ctx, NodeUpdateTextResult(version=node.version), values)


def _update_style(ctx: Context, payload: NodeUpdateStylePayload) -> Applied:
    node = _live_node(ctx, payload.node_id)
    patch: Mapping[str, Any] = payload.style_patch
    merged = _merge(node.style, patch)
    _check_style(ctx, merged)
    values = {"style": {key: node.style.get(key) for key in patch}}
    style_seqs = dict(node.style_seqs)
    for key in patch:
        style_seqs[key] = ctx.stamp(stamps.node_style(node.pk, key), style_seqs.get(key, 0))
    node.style = merged
    node.style_seqs = style_seqs
    node.version += 1
    node.last_seq = ctx.seq
    node.updated_at = ctx.now
    node.save(update_fields=["style", "style_seqs", "version", "last_seq", "updated_at"])
    return _applied(ctx, NodeUpdateStyleResult(style=merged, version=node.version), values)  # type: ignore[arg-type]


def _move_node(ctx: Context, payload: NodeMovePayload) -> Applied:
    node = _live_node(ctx, payload.node_id)
    if node.parent_id is None:
        raise RootImmutable
    _require_live_parent(ctx, payload.parent_id)
    if payload.parent_id in selectors.descendant_ids(ctx.map_id, node.pk):
        raise Cycle
    _check_depth(ctx, payload.parent_id, selectors.subtree_height(ctx.map_id, node.pk))
    old_parent = node.parent_id
    values = {
        "parent_id": str(old_parent),
        "after_id": _str(_anchor_before(ctx, old_parent, node.position)),
    }
    placement = _place(ctx, payload.parent_id, payload.after_id, moving_id=node.pk)
    if payload.parent_id == old_parent:
        rebalanced = _write_positions(
            ctx, old_parent, placement.rebalanced, {node.pk: placement.key}
        )
    else:
        rebalanced = _write_positions(ctx, payload.parent_id, placement.rebalanced)
    struct_seq = ctx.stamp(stamps.node_struct(node.pk), node.struct_seq)
    Node.objects.filter(map_id=ctx.map_id, pk=node.pk).update(
        parent_id=payload.parent_id, position=placement.key, struct_seq=struct_seq, **_bump(ctx)
    )
    result = NodeMoveResult(position=placement.key, version=node.version + 1, rebalanced=rebalanced)
    return _applied(ctx, result, values)


def _subtree_changed(links: QuerySet[Link], node_ids: list[uuid.UUID], base_seq: int) -> bool:
    """Return whether a live subtree row or a live link touching it changed after ``base_seq``."""
    return (
        Node.objects.filter(pk__in=node_ids, last_seq__gt=base_seq).exists()
        or links.filter(last_seq__gt=base_seq).exists()
    )


def _delete_node(ctx: Context, payload: NodeDeletePayload) -> Applied:
    node = _live_node(ctx, payload.node_id)
    if node.parent_id is None:
        raise RootImmutable
    if payload.base_seq > ctx.map.version:
        raise DomainValidationError(_BASE_AHEAD)
    rows = sorted(selectors.subtree(ctx.map_id, node.pk), key=lambda row: (row.depth, row.id))
    node_ids = [row.id for row in rows]
    links = Link.objects.filter(map_id=ctx.map_id, deleted_at__isnull=True).filter(
        Q(source_id__in=node_ids) | Q(target_id__in=node_ids)
    )
    link_ids = sorted(links.values_list("id", flat=True))
    if ctx.inverse:
        # Undo/redo may delete exactly the rows the reversed operation brought to
        # life (their stamps were checked against its record before this runs);
        # anything another actor created, restored or deleted since is a conflict.
        owned = ctx.owned
        if owned is None or set(node_ids) != owned.nodes or set(link_ids) != owned.links:
            raise SubtreeChanged
    elif _subtree_changed(links, node_ids, payload.base_seq):
        raise SubtreeChanged
    values = {"anchor": _str(_anchor_before(ctx, node.parent_id, node.position))}
    marker = {"deleted_at": ctx.now, "deleted_by_seq": ctx.seq, **_bump(ctx)}
    Node.objects.filter(map_id=ctx.map_id, pk__in=node_ids).update(**marker)
    if link_ids:
        Link.objects.filter(map_id=ctx.map_id, pk__in=link_ids).update(**marker)
    return _applied(ctx, NodeDeleteResult(node_ids=node_ids, link_ids=link_ids), values)


def _recorded_anchor(ctx: Context, deleted_by_seq: int) -> uuid.UUID | None:
    """Return the anchor the deleting operation recorded for the subtree root."""
    preimage = (
        Operation.objects.filter(map_id=ctx.map_id, seq=deleted_by_seq)
        .values_list("preimage", flat=True)
        .first()
    )
    anchor = None if preimage is None else preimage["values"].get("anchor")
    return None if anchor is None else uuid.UUID(anchor)


def _restore_links(ctx: Context, marker: int) -> tuple[list[Link], list[uuid.UUID]]:
    """Revive links of ``marker`` whose endpoints are live and whose pair is free."""
    marked = list(Link.objects.filter(map_id=ctx.map_id, deleted_by_seq=marker).order_by("id"))
    if not marked:
        return [], []
    endpoints = {link.source_id for link in marked} | {link.target_id for link in marked}
    live = set(
        Node.objects.filter(
            map_id=ctx.map_id, pk__in=endpoints, deleted_at__isnull=True
        ).values_list("id", flat=True)
    )
    taken = set(
        Link.objects.filter(
            map_id=ctx.map_id,
            deleted_at__isnull=True,
            source_id__in={link.source_id for link in marked},
            target_id__in={link.target_id for link in marked},
        ).values_list("source_id", "target_id")
    )
    revived: list[Link] = []
    skipped: list[uuid.UUID] = []
    for link in marked:
        restorable = link.source_id in live and link.target_id in live
        if restorable and (link.source_id, link.target_id) not in taken:
            revived.append(link)
        else:
            skipped.append(link.pk)
    _check_link_count(ctx, len(revived))
    if revived:
        Link.objects.filter(map_id=ctx.map_id, pk__in=[link.pk for link in revived]).update(
            deleted_at=None, deleted_by_seq=None, **_bump(ctx)
        )
    for link in revived:
        link.version += 1
        link.deleted_at = None
        ctx.vouch(stamps.link_label(link.pk), link.label_seq)
    return revived, skipped


def _revived_depths(ctx: Context, root_id: uuid.UUID, marker: int) -> dict[uuid.UUID, int]:
    """Depth below ``root_id`` of every row the deleting operation ``marker`` marked.

    Only rows of that operation are read: older tombstones under the subtree,
    however many, are never visited.
    """
    rows = list(
        Node.objects.filter(map_id=ctx.map_id, deleted_by_seq=marker).values_list("id", "parent_id")
    )
    children: dict[uuid.UUID | None, list[uuid.UUID]] = {}
    for node_id, parent_id in rows:
        children.setdefault(parent_id, []).append(node_id)
    depths = {root_id: 0}
    frontier = [root_id]
    while frontier:
        current = frontier.pop()
        for child in children.get(current, ()):
            depths[child] = depths[current] + 1
            frontier.append(child)
    return depths


def _restore_node(ctx: Context, payload: NodeRestorePayload) -> Applied:
    node = _node(ctx, payload.node_id)
    marker = payload.deleted_by_seq
    if node.deleted_by_seq != marker or node.parent_id is None:
        raise StaleTarget
    _require_live_parent(ctx, node.parent_id)
    depths = _revived_depths(ctx, node.pk, marker)
    # Count and depth limits hold for restores; content limits apply to new input only.
    _check_node_count(ctx, len(depths))
    _check_depth(ctx, node.parent_id, max(depths.values()))
    placement = _place(ctx, node.parent_id, _recorded_anchor(ctx, marker))
    rebalanced = _write_positions(ctx, node.parent_id, placement.rebalanced)
    revive = {"deleted_at": None, "deleted_by_seq": None, **_bump(ctx)}
    Node.objects.filter(map_id=ctx.map_id, pk=node.pk).update(position=placement.key, **revive)
    Node.objects.filter(map_id=ctx.map_id, deleted_by_seq=marker).update(**revive)
    links, skipped = _restore_links(ctx, marker)
    revived = sorted(
        Node.objects.filter(map_id=ctx.map_id, pk__in=list(depths)),
        key=lambda row: (depths[row.pk], row.position, row.pk),
    )
    for row in revived:
        # Undoing this restore later requires the revived rows unchanged. A redo
        # may reinstate an older stamp, so "stamp <= base" alone cannot tell.
        ctx.vouch(stamps.node_text(row.pk), row.text_seq)
        ctx.vouch(stamps.node_struct(row.pk), row.struct_seq)
        for key in STYLE_KEYS:
            ctx.vouch(stamps.node_style(row.pk, key), int(row.style_seqs.get(key, 0)))
    result = NodeRestoreResult(
        nodes=[node_state(row) for row in revived],
        links=[link_state(link) for link in links],
        skipped_links=skipped,
        rebalanced=rebalanced,
    )
    return _applied(ctx, result, {})


# ---------------------------------------------------------------- link handlers


def _create_link(ctx: Context, payload: LinkCreatePayload) -> Applied:
    _require_new_id(Link, payload.link_id)
    if payload.source_id == payload.target_id:
        raise DomainValidationError(_SELF_LINK)
    endpoints = dict(
        Node.objects.filter(
            map_id=ctx.map_id, pk__in=[payload.source_id, payload.target_id]
        ).values_list("id", "deleted_at")
    )
    if len(endpoints) != 2:  # noqa: PLR2004 - source and target
        raise DomainNotFound
    if any(deleted is not None for deleted in endpoints.values()):
        raise NodeDeleted
    _check_label(ctx, payload.label)
    if Link.objects.filter(
        map_id=ctx.map_id,
        source_id=payload.source_id,
        target_id=payload.target_id,
        deleted_at__isnull=True,
    ).exists():
        raise DomainValidationError(_PAIR_TAKEN)
    _check_link_count(ctx, 1)
    link = _insert(
        Link,
        id=payload.link_id,
        map_id=ctx.map_id,
        source_id=payload.source_id,
        target_id=payload.target_id,
        label=payload.label,
        version=1,
        label_seq=ctx.stamp(stamps.link_label(payload.link_id), 0),
        last_seq=ctx.seq,
        created_at=ctx.now,
        updated_at=ctx.now,
    )
    return _applied(ctx, LinkCreateResult(link=link_state(link)), {})


def _update_link(ctx: Context, payload: LinkUpdatePayload | LinkUpdateInversePayload) -> Applied:
    link = _live_link(ctx, payload.link_id)
    if isinstance(payload, LinkUpdatePayload) and payload.prev_version != link.version:
        raise VersionConflict(link_state(link).model_dump(mode="json"))
    _check_label(ctx, payload.label)
    values = {"label": link.label}
    link.label = payload.label
    link.label_seq = ctx.stamp(stamps.link_label(link.pk), link.label_seq)
    link.version += 1
    link.last_seq = ctx.seq
    link.updated_at = ctx.now
    link.save(update_fields=["label", "label_seq", "version", "last_seq", "updated_at"])
    return _applied(ctx, LinkUpdateResult(version=link.version), values)


def _delete_link(ctx: Context, payload: LinkDeletePayload) -> Applied:
    link = _live_link(ctx, payload.link_id)
    Link.objects.filter(map_id=ctx.map_id, pk=link.pk).update(
        deleted_at=ctx.now, deleted_by_seq=ctx.seq, **_bump(ctx)
    )
    return _applied(ctx, LinkDeleteResult(), {})


def _restore_link(ctx: Context, payload: LinkRestorePayload) -> Applied:
    link = Link.objects.filter(map_id=ctx.map_id, pk=payload.link_id).first()
    if link is None:
        raise DomainNotFound
    if link.deleted_by_seq != payload.deleted_by_seq:
        raise StaleTarget
    live = Node.objects.filter(
        map_id=ctx.map_id, pk__in=[link.source_id, link.target_id], deleted_at__isnull=True
    ).count()
    if live != 2:  # noqa: PLR2004 - source and target
        raise ParentDeleted
    if Link.objects.filter(
        map_id=ctx.map_id,
        source_id=link.source_id,
        target_id=link.target_id,
        deleted_at__isnull=True,
    ).exists():
        raise StaleTarget
    _check_link_count(ctx, 1)
    Link.objects.filter(map_id=ctx.map_id, pk=link.pk).update(
        deleted_at=None, deleted_by_seq=None, **_bump(ctx)
    )
    link.version += 1
    ctx.vouch(stamps.link_label(link.pk), link.label_seq)
    return _applied(ctx, LinkRestoreResult(link=link_state(link)), {})


# ---------------------------------------------------------------- map handlers


def _update_settings(ctx: Context, payload: MapUpdateSettingsPayload) -> Applied:
    current = ctx.map
    patch: Mapping[str, Any] = payload.settings_patch
    merged = _merge(current.settings, patch)
    maximum = limits.current().max_settings_bytes
    if not ctx.inverse and encoded_size(merged) > maximum:
        raise limits.LimitExceeded(limits.MAX_SETTINGS_BYTES, maximum)
    values = {"settings": {key: current.settings.get(key) for key in patch}}
    settings_seqs = dict(current.settings_seqs)
    for key in patch:
        settings_seqs[key] = ctx.stamp(stamps.setting(key), settings_seqs.get(key, 0))
    # Saved by the service together with the new map version.
    current.settings = merged
    current.settings_seqs = settings_seqs
    return _applied(ctx, MapUpdateSettingsResult(settings=merged), values)  # type: ignore[arg-type]


# ---------------------------------------------------------------- registry


def _str(value: uuid.UUID | None) -> str | None:
    return None if value is None else str(value)


def _applied(ctx: Context, result: ContractModel, values: dict[str, Any]) -> Applied:
    preimage = Preimage(seq=ctx.seq, values=values, before=dict(ctx.before), after=dict(ctx.after))
    return Applied(result=result, preimage=preimage)


type Handler = Callable[[Context, Any], Applied]

#: kind -> handler. Adding a kind touches the schema, this registry, the
#: inverter, the tests and the realtime protocol document.
HANDLERS: Final[Mapping[str, Handler]] = {
    "node.create": _create_node,
    "node.update_text": _update_text,
    "node.update_style": _update_style,
    "node.move": _move_node,
    "node.delete": _delete_node,
    "node.restore": _restore_node,
    "link.create": _create_link,
    "link.update": _update_link,
    "link.delete": _delete_link,
    "link.restore": _restore_link,
    "map.update_settings": _update_settings,
}


def apply(kind: str, payload: ContractModel, ctx: Context) -> Applied:
    """Apply ``payload`` of ``kind`` to the locked map in ``ctx``."""
    return HANDLERS[kind](ctx, payload)
