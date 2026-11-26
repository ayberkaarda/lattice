"""Reads of the exports app: one consistent, authorized snapshot of a map plus its title."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from apps.maps import limits
from apps.maps import selectors as map_selectors
from apps.workspaces.permissions import Action

if TYPE_CHECKING:
    import uuid

    from apps.accounts.models import User


@dataclass(frozen=True, slots=True)
class ExportSource:
    """Everything an export is rendered from, read at one instant."""

    title: str
    snapshot: map_selectors.Snapshot


def export_source(map_id: uuid.UUID, user: User) -> ExportSource:
    """Read the title and the snapshot of a map from one database snapshot.

    The read runs in :func:`apps.maps.selectors.authorized_read`, so the
    caller's membership is checked inside the same snapshot and a concurrent
    removal cannot leak content written afterwards. The export is bounded by
    the map size limits: a map holding more live nodes or links than the
    configured maximum (possible only after the limit was lowered) is refused
    with ``LIMIT_EXCEEDED`` instead of being rendered without bound.
    """
    limit = limits.current()
    with map_selectors.authorized_read(map_id, user, Action.READ) as found:
        # Counted in the same snapshot before any row is loaded.
        counts = map_selectors.live_counts(map_id)
        if counts.nodes > limit.max_nodes_per_map:
            raise limits.LimitExceeded(limits.MAX_NODES_PER_MAP, limit.max_nodes_per_map)
        if counts.links > limit.max_links_per_map:
            raise limits.LimitExceeded(limits.MAX_LINKS_PER_MAP, limit.max_links_per_map)
        snap = map_selectors.snapshot(map_id)
    return ExportSource(title=found.map.title, snapshot=snap)
