"""Helpers for the map API tests."""

from __future__ import annotations

from typing import Any

from apps.maps.models import Link, Map, Node, NodeViewState

PROBLEM_KEYS = {"type", "title", "status", "detail", "reason", "instance"}


def maps_url(slug: str) -> str:
    """Return the map list URL of a workspace."""
    return f"/api/v1/workspaces/{slug}/maps/"


def map_url(map_id: object, suffix: str = "") -> str:
    """Return the URL of a map, or of one of its sub-resources."""
    return f"/api/v1/maps/{map_id}/{suffix}"


def view_state_node_url(map_id: object, node_id: object) -> str:
    """Return the view-state URL of one node."""
    return f"/api/v1/maps/{map_id}/view-state/nodes/{node_id}/"


def db_state() -> tuple[list[tuple[Any, ...]], ...]:
    """Every map, node, link and view-state row, for unchanged-state checks."""
    return (
        sorted(
            Map.objects.values_list(
                "id", "workspace_id", "title", "version", "settings", "archived_at", "updated_at"
            )
        ),
        sorted(Node.objects.values_list("id", "map_id", "parent_id", "position", "text")),
        sorted(Link.objects.values_list("id", "map_id", "source_id", "target_id", "label")),
        sorted(NodeViewState.objects.values_list("id", "user_id", "node_id", "collapsed")),
    )
