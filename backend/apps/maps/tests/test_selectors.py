"""Read selectors: the recursive CTEs, sibling order, counts and view state."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from apps.maps import selectors
from apps.maps.limits import LimitExceeded
from apps.maps.models import Node, NodeViewState
from apps.maps.serializers import MapSerializer
from apps.maps.tests.factories import add_link, add_node, make_map, root_of
from common.exceptions import DomainNotFound

if TYPE_CHECKING:
    import uuid

    from pytest_django.fixtures import Settings

    from apps.maps.tests.conftest import MapWorld


def _delete(node: Node, seq: int = 7) -> None:
    Node.objects.filter(pk=node.pk).update(deleted_at=timezone.now(), deleted_by_seq=seq)


def _limit(settings: Settings, **values: int) -> None:
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, **values}


def test_subtree_walks_live_nodes_with_depths(maps_world: MapWorld) -> None:
    sibling = add_node(maps_world.root, "sibling")

    rows = selectors.subtree(maps_world.plan.pk, maps_world.root.pk)

    assert {(row.id, row.depth) for row in rows} == {
        (maps_world.root.pk, 0),
        (maps_world.child.pk, 1),
        (sibling.pk, 1),
        (maps_world.grandchild.pk, 2),
    }
    assert selectors.descendant_ids(maps_world.plan.pk, maps_world.child.pk) == {
        maps_world.child.pk,
        maps_world.grandchild.pk,
    }
    assert selectors.subtree_height(maps_world.plan.pk, maps_world.root.pk) == 2
    assert selectors.subtree_height(maps_world.plan.pk, maps_world.grandchild.pk) == 0


def test_subtree_stops_at_deleted_nodes_unless_asked(maps_world: MapWorld) -> None:
    _delete(maps_world.child)
    plan = maps_world.plan.pk

    assert selectors.descendant_ids(plan, maps_world.root.pk) == {maps_world.root.pk}
    assert selectors.descendant_ids(plan, maps_world.child.pk) == set()
    assert selectors.descendant_ids(plan, maps_world.root.pk, include_deleted=True) == {
        maps_world.root.pk,
        maps_world.child.pk,
        maps_world.grandchild.pk,
    }


def test_subtree_is_scoped_by_map(maps_world: MapWorld) -> None:
    assert selectors.subtree(maps_world.foreign.pk, maps_world.child.pk) == []
    assert selectors.descendant_ids(maps_world.plan.pk, maps_world.foreign_root.pk) == set()


def test_depth_of(maps_world: MapWorld) -> None:
    plan = maps_world.plan.pk

    assert selectors.depth_of(plan, maps_world.root.pk) == 0
    assert selectors.depth_of(plan, maps_world.child.pk) == 1
    assert selectors.depth_of(plan, maps_world.grandchild.pk) == 2
    assert selectors.depth_of(plan, maps_world.foreign_root.pk) is None


def test_walks_ignore_a_lowered_admission_depth(maps_world: MapWorld, settings: Settings) -> None:
    """A tree valid under a larger limit is still walked completely (never truncated)."""
    tip = maps_world.grandchild
    for level in range(5):
        tip = add_node(tip, f"level {level}")
    _limit(settings, MAX_TREE_DEPTH=4)
    plan = maps_world.plan.pk

    rows = selectors.subtree(plan, maps_world.root.pk)
    assert len(rows) == 8
    assert max(row.depth for row in rows) == 7
    assert selectors.depth_of(plan, tip.pk) == 7
    assert selectors.subtree_height(plan, maps_world.root.pk) == 7


def test_walks_beyond_the_safety_cap_are_rejected(
    maps_world: MapWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Data deeper than the hard cap is refused as a whole, never handled partially."""
    tip = maps_world.grandchild
    for level in range(4):
        tip = add_node(tip, f"level {level}")
    monkeypatch.setattr(selectors, "TREE_WALK_CAP", 5, raising=False)
    plan = maps_world.plan.pk

    with pytest.raises(LimitExceeded) as walk:
        selectors.subtree(plan, maps_world.root.pk, include_deleted=True)
    with pytest.raises(LimitExceeded) as climb:
        selectors.depth_of(plan, tip.pk)
    assert walk.value.extra["limit"] == climb.value.extra["limit"] == "MAX_TREE_DEPTH"
    # Exactly at the cap is fine.
    assert len(selectors.subtree(plan, maps_world.child.pk)) == 6


def test_authorization_does_not_count_rows(maps_world: MapWorld) -> None:
    with CaptureQueriesContext(connection) as context:
        selectors.get_map_for_member(maps_world.plan.pk, maps_world.viewer)

    sql = " ".join(query["sql"].upper() for query in context.captured_queries)
    assert len(context.captured_queries) == 1
    assert "COUNT(" not in sql
    assert "MAPS_NODE" not in sql


def test_a_long_chain_is_walked_completely(maps_world: MapWorld) -> None:
    tip = maps_world.grandchild
    for level in range(250):
        tip = add_node(tip, f"level {level}")

    assert selectors.depth_of(maps_world.plan.pk, tip.pk) == 252
    assert selectors.subtree_height(maps_world.plan.pk, maps_world.root.pk) == 252


def test_live_siblings_use_byte_order(maps_world: MapWorld) -> None:
    parent = maps_world.grandchild
    for key in ("a", "B", "b", "Z", "0z", "V"):
        add_node(parent, key, position=key)
    gone = add_node(parent, "gone", position="c")
    _delete(gone)

    siblings = selectors.live_siblings(maps_world.plan.pk, parent.pk)

    assert [key for _, key in siblings] == ["0z", "B", "V", "Z", "a", "b"]
    excluded = siblings[0][0]
    assert [
        key for _, key in selectors.live_siblings(maps_world.plan.pk, parent.pk, exclude=excluded)
    ] == ["B", "V", "Z", "a", "b"]


def test_live_counts(maps_world: MapWorld) -> None:
    extra = add_node(maps_world.root, "extra")
    add_link(maps_world.child, extra)
    _delete(extra)

    counts = selectors.live_counts(maps_world.plan.pk)

    assert (counts.nodes, counts.links) == (3, 2)
    with pytest.raises(DomainNotFound):
        selectors.live_counts(maps_world.workspace.pk)


def test_maps_carry_live_counts(maps_world: MapWorld) -> None:
    found = MapSerializer(selectors.maps_of_workspace(maps_world.workspace.pk), many=True).data
    rows = {item["id"]: (item["node_count"], item["link_count"]) for item in found}

    assert rows == {str(maps_world.plan.pk): (3, 1), str(maps_world.old.pk): (1, 0)}


def test_get_map_for_member(maps_world: MapWorld) -> None:
    found = selectors.get_map_for_member(maps_world.plan.pk, maps_world.viewer)

    assert found.map.pk == maps_world.plan.pk
    assert found.role == "viewer"
    with pytest.raises(DomainNotFound):
        selectors.get_map_for_member(maps_world.plan.pk, maps_world.outsider)
    with pytest.raises(DomainNotFound):
        selectors.get_map_for_member(maps_world.foreign.pk, maps_world.owner)


@pytest.mark.parametrize("raw", ["nope", "", "1234"])
def test_parse_id_rejects_garbage(raw: str) -> None:
    with pytest.raises(DomainNotFound):
        selectors.parse_id(raw)


def test_collapsed_ids_ignore_deleted_nodes_until_restored(maps_world: MapWorld) -> None:
    for node, collapsed in ((maps_world.child, True), (maps_world.root, False)):
        NodeViewState.objects.create(
            user=maps_world.owner, map=maps_world.plan, node=node, collapsed=collapsed
        )
    NodeViewState.objects.create(
        user=maps_world.editor, map=maps_world.plan, node=maps_world.grandchild, collapsed=True
    )
    plan = maps_world.plan.pk

    assert selectors.collapsed_node_ids(plan, maps_world.owner) == [maps_world.child.pk]
    _delete(maps_world.child)
    assert selectors.collapsed_node_ids(plan, maps_world.owner) == []
    Node.objects.filter(pk=maps_world.child.pk).update(deleted_at=None, deleted_by_seq=None)
    assert selectors.collapsed_node_ids(plan, maps_world.owner) == [maps_world.child.pk]


def test_snapshot_contains_live_rows_only(maps_world: MapWorld) -> None:
    gone = add_node(maps_world.root, "gone")
    _delete(gone)

    snap = selectors.snapshot(maps_world.plan.pk)

    assert snap.version == 0
    assert snap.settings == {}
    ids: list[uuid.UUID] = [node["id"] for node in snap.nodes]
    assert ids[0] == maps_world.root.pk
    assert set(ids) == {maps_world.root.pk, maps_world.child.pk, maps_world.grandchild.pk}
    assert set(snap.nodes[0]) == set(selectors.SNAPSHOT_NODE_FIELDS)
    assert [link["id"] for link in snap.links] == [maps_world.link.pk]
    assert set(snap.links[0]) == set(selectors.SNAPSHOT_LINK_FIELDS)


def test_snapshot_of_a_missing_map(maps_world: MapWorld) -> None:
    with pytest.raises(DomainNotFound):
        selectors.snapshot(maps_world.workspace.pk)


def test_snapshot_orders_children_by_position(maps_world: MapWorld) -> None:
    empty = make_map(maps_world.workspace, created_by=maps_world.owner, title="Ordered")
    root = root_of(empty)
    for key in ("b", "B", "a"):
        add_node(root, key, position=key)

    texts = [node["text"] for node in selectors.snapshot(empty.pk).nodes]

    assert texts == ["Ordered", "B", "a", "b"]
