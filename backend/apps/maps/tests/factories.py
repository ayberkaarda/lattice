"""Test helpers that build maps, nodes and links (reusable by other apps' tests).

A map must always have a root (a deferred trigger checks it at commit), so
:func:`make_map` creates the map and its root in one transaction, like the
service does. :func:`add_node` and :func:`add_link` write rows directly with
keys from :mod:`apps.maps.ordering`, appending after the last live sibling.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from django.db import transaction

from apps.maps import ordering
from apps.maps.models import Link, Map, Node

if TYPE_CHECKING:
    from apps.accounts.models import User
    from apps.workspaces.models import Workspace


def make_map(workspace: Workspace, *, created_by: User, title: str = "Plan", **fields: Any) -> Map:  # noqa: ANN401
    """Create a map with its root node (``map.root`` is not a field: use :func:`root_of`)."""
    with transaction.atomic():
        created = Map.objects.create(
            workspace=workspace, title=title, created_by=created_by, **fields
        )
        Node.objects.create(map=created, parent=None, position=ordering.FIRST_KEY, text=title)
    return created


def root_of(owner: Map) -> Node:
    """Return the root node of a map."""
    return Node.objects.get(map=owner, parent__isnull=True)


def add_node(parent: Node, text: str = "", **fields: Any) -> Node:  # noqa: ANN401
    """Append a live child after the last live child of ``parent``."""
    last = (
        Node.objects.filter(map_id=parent.map_id, parent=parent, deleted_at__isnull=True)
        .order_by("-position")
        .values_list("position", flat=True)
        .first()
    )
    fields.setdefault("position", ordering.key_between(last, None))
    return Node.objects.create(map_id=parent.map_id, parent=parent, text=text, **fields)


def add_link(source: Node, target: Node, **fields: Any) -> Link:  # noqa: ANN401
    """Create a live link between two nodes of the same map."""
    return Link.objects.create(map_id=source.map_id, source=source, target=target, **fields)
