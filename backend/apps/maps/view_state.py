"""Per-user view state of nodes (``collapsed``), specification 2.3.

View state belongs to one user: any member may read and write their own,
it is never an operation, never broadcast and never undone. Writes authorize
and lock the map like every other map writer (``lock_map`` inside
``bounded_atomic``), so archiving (which removes every row of the map)
cannot interleave with them. The number of rows a user keeps in one map is
bounded by ``MAX_NODES_PER_MAP``.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from apps.maps import limits, locking
from apps.maps.errors import NodeDeleted
from apps.maps.models import Node, NodeViewState
from apps.maps.services import lock_map
from apps.workspaces.permissions import Action
from common.exceptions import DomainNotFound

if TYPE_CHECKING:
    import uuid

    from apps.accounts.models import User


def _node_deleted(map_id: uuid.UUID, node_id: uuid.UUID) -> bool:
    """Return whether the node is deleted; raise 404 unless it is a node of this map."""
    found = Node.objects.filter(map_id=map_id, pk=node_id).values_list("deleted_at", flat=True)
    if not found:
        raise DomainNotFound
    return found[0] is not None


def set_collapsed(*, map_id: uuid.UUID, actor: User, node_id: uuid.UUID, collapsed: bool) -> None:
    """Store the actor's ``collapsed`` flag for a live node of the map."""
    maximum = limits.current().max_nodes_per_map
    with locking.bounded_atomic():
        lock_map(map_id=map_id, actor=actor, action=Action.OWN_VIEW_STATE)
        if _node_deleted(map_id, node_id):
            raise NodeDeleted
        mine = NodeViewState.objects.filter(map_id=map_id, user=actor)
        if not mine.filter(node_id=node_id).exists() and mine.count() >= maximum:
            raise limits.LimitExceeded(limits.MAX_NODES_PER_MAP, maximum)
        NodeViewState.objects.bulk_create(
            [NodeViewState(user=actor, map_id=map_id, node_id=node_id, collapsed=collapsed)],
            update_conflicts=True,
            unique_fields=["user", "node"],
            update_fields=["collapsed"],
        )


def clear(*, map_id: uuid.UUID, actor: User, node_id: uuid.UUID) -> None:
    """Forget the actor's view state of a node of the map (deleted nodes too)."""
    with locking.bounded_atomic():
        lock_map(map_id=map_id, actor=actor, action=Action.OWN_VIEW_STATE)
        _node_deleted(map_id, node_id)
        NodeViewState.objects.filter(map_id=map_id, user=actor, node_id=node_id).delete()
