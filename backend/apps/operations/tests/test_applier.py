"""Every operation kind: applied, inverted from its preimage, and every invariant violated.

Each rejection leaves the map, its rows and the log unchanged.
"""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING, Any

import pytest

from apps.maps.models import Link, Map, Node
from apps.maps.tests.factories import add_link, add_node, make_map, root_of
from apps.operations.models import Operation
from apps.operations.tests.helpers import (
    create_node,
    logical_content,
    new_id,
    node,
    operation,
    submit,
    undo,
    version,
)
from common.exceptions import DomainError, Reason

if TYPE_CHECKING:
    from pytest_django.fixtures import Settings

    from apps.operations.tests.conftest import OpsWorld


def _rows() -> tuple[list[tuple[Any, ...]], ...]:
    return (
        sorted(Map.objects.values_list("id", "version", "settings", "settings_seqs")),
        sorted(
            Node.objects.values_list(
                "id", "parent_id", "position", "text", "style", "version", "last_seq", "deleted_at"
            )
        ),
        sorted(Link.objects.values_list("id", "label", "version", "last_seq", "deleted_at")),
        sorted(Operation.objects.values_list("map_id", "seq")),
    )


def _rejects(world: OpsWorld, kind: str, payload: dict[str, Any], reason: Reason) -> DomainError:
    before = _rows()
    with pytest.raises(DomainError) as caught:
        submit(world.map, world.editor, kind, payload)
    assert caught.value.reason == reason, caught.value.detail
    assert _rows() == before
    return caught.value


def _undo_last(world: OpsWorld) -> dict[str, Any]:
    return undo(world.map, world.editor, version(world.map))


def _child(world: OpsWorld, text: str = "child", parent: Node | None = None) -> str:
    created = create_node(world.map, world.editor, parent or world.root, text)
    return str(created["result"]["node"]["id"])


# ---------------------------------------------------------------- node.create


def test_create_places_the_node_and_stores_the_inverse(ops_world: OpsWorld) -> None:
    before = logical_content(ops_world.map)
    first = _child(ops_world, "first")
    created = create_node(
        ops_world.map,
        ops_world.editor,
        ops_world.root,
        "second",
        after=first,
        style={"icon": "star"},
    )

    state = created["result"]["node"]
    assert created["seq"] == 2
    assert state["parent_id"] == str(ops_world.root.pk)
    assert state["text"] == "second"
    assert state["style"] == {"icon": "star"}
    assert state["version"] == 1
    assert created["result"]["rebalanced"] == []
    row = node(state["id"])
    assert row.position > node(first).position
    assert (row.created_seq, row.text_seq, row.struct_seq, row.last_seq) == (2, 2, 2, 2)
    assert row.style_seqs == {"icon": 2}
    stored = operation(ops_world.map, 2)
    assert stored.inverse == {
        "kind": "node.delete",
        "payload": {"node_id": state["id"], "base_seq": 2},
    }
    assert stored.preimage["stamps"]["before"] == {
        f"n:{state['id']}:text": 0,
        f"n:{state['id']}:struct": 0,
        f"n:{state['id']}:style:icon": 0,
        # Absent style keys are guarded at stamp 0 (another actor adding one conflicts).
        f"n:{state['id']}:style:color": 0,
    }
    after = stored.preimage["stamps"]["after"]
    assert after.pop(f"n:{state['id']}:style:color") == 0
    assert set(after.values()) == {2}
    assert version(ops_world.map) == 2

    _undo_last(ops_world)
    undo(ops_world.map, ops_world.editor, 1)
    assert logical_content(ops_world.map) == before


def test_create_without_anchor_goes_first(ops_world: OpsWorld) -> None:
    first = _child(ops_world, "first")
    created = create_node(ops_world.map, ops_world.editor, ops_world.root, "zero")

    assert node(created["result"]["node"]["id"]).position < node(first).position


def test_create_rebalances_full_sibling_keys(ops_world: OpsWorld) -> None:
    low = add_node(ops_world.root, "low", position="V" + "0" * 62 + "1")
    high = add_node(ops_world.root, "high", position="V" + "0" * 62 + "2")
    before = logical_content(ops_world.map)

    created = create_node(ops_world.map, ops_world.editor, ops_world.root, "mid", after=low)

    placements = created["result"]["rebalanced"]
    assert [p["node_id"] for p in placements] == [str(low.pk), str(high.pk)]
    assert all(p["version"] == 2 for p in placements)
    for placement in placements:
        row = node(placement["node_id"])
        assert (row.position, row.version, row.last_seq) == (placement["position"], 2, 1)
        # A rebalance keeps the logical placement, so it is not a struct write.
        assert row.struct_seq == 0
    mid = node(created["result"]["node"]["id"])
    assert node(low.pk).position < mid.position < node(high.pk).position

    _undo_last(ops_world)
    assert logical_content(ops_world.map) == before


@pytest.mark.parametrize("where", ["unknown", "other map"])
def test_create_under_a_parent_outside_the_map_is_not_found(
    ops_world: OpsWorld, where: str
) -> None:
    other = make_map(ops_world.map.workspace, created_by=ops_world.owner, title="Other")
    parent = uuid.uuid7() if where == "unknown" else root_of(other).pk
    payload: dict[str, Any] = {
        "node_id": new_id(),
        "parent_id": str(parent),
        "after_id": None,
        "text": "",
        "style": {},
    }

    _rejects(ops_world, "node.create", payload, Reason.NOT_FOUND)


def test_create_under_a_deleted_parent(ops_world: OpsWorld) -> None:
    gone = add_node(ops_world.root, "gone", deleted_at="2026-01-01T00:00:00Z", deleted_by_seq=1)
    payload: dict[str, Any] = {
        "node_id": new_id(),
        "parent_id": str(gone.pk),
        "after_id": None,
        "text": "",
        "style": {},
    }

    _rejects(ops_world, "node.create", payload, Reason.PARENT_DELETED)


def test_create_with_an_anchor_under_another_parent(ops_world: OpsWorld) -> None:
    child = add_node(ops_world.root, "child")
    grandchild = add_node(child, "grandchild")
    payload: dict[str, Any] = {
        "node_id": new_id(),
        "parent_id": str(ops_world.root.pk),
        "after_id": str(grandchild.pk),
        "text": "",
        "style": {},
    }

    _rejects(ops_world, "node.create", payload, Reason.INVALID_ANCHOR)


def test_create_with_a_taken_id_reveals_nothing(ops_world: OpsWorld) -> None:
    other = make_map(ops_world.map.workspace, created_by=ops_world.owner, title="Other")
    taken = add_node(root_of(other), "secret text")
    payload: dict[str, Any] = {
        "node_id": str(taken.pk),
        "parent_id": str(ops_world.root.pk),
        "after_id": None,
    }
    payload |= {"text": "", "style": {}}

    error = _rejects(ops_world, "node.create", payload, Reason.INVALID_PAYLOAD)

    assert "secret" not in error.detail
    assert error.extra == {}


def test_create_respects_depth_node_text_and_style_limits(
    ops_world: OpsWorld, settings: Settings
) -> None:
    child = add_node(ops_world.root, "child")
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_TREE_DEPTH": 2}
    deep: dict[str, Any] = {
        "node_id": new_id(),
        "parent_id": str(child.pk),
        "after_id": None,
        "text": "",
        "style": {},
    }
    error = _rejects(ops_world, "node.create", deep, Reason.LIMIT_EXCEEDED)
    assert error.extra == {"limit": "MAX_TREE_DEPTH", "maximum": 2}

    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_NODES_PER_MAP": 2}
    flat = {"node_id": new_id(), "parent_id": str(ops_world.root.pk), "after_id": None}
    error = _rejects(
        ops_world, "node.create", flat | {"text": "", "style": {}}, Reason.LIMIT_EXCEEDED
    )
    assert error.extra["limit"] == "MAX_NODES_PER_MAP"

    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_NODES_PER_MAP": 10}
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_NODE_TEXT_LENGTH": 3}
    error = _rejects(
        ops_world, "node.create", flat | {"text": "four", "style": {}}, Reason.LIMIT_EXCEEDED
    )
    assert error.extra["limit"] == "MAX_NODE_TEXT_LENGTH"

    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_STYLE_BYTES": 10}
    styled = flat | {"text": "", "style": {"color": "#aabbcc"}}
    error = _rejects(ops_world, "node.create", styled, Reason.LIMIT_EXCEEDED)
    assert error.extra["limit"] == "MAX_STYLE_BYTES"


# ---------------------------------------------------------------- node.update_text


def test_update_text_bumps_the_version_and_inverts(ops_world: OpsWorld) -> None:
    child = _child(ops_world, "before")

    updated = submit(
        ops_world.map,
        ops_world.editor,
        "node.update_text",
        {"node_id": child, "text": "after", "prev_version": 1},
    )

    assert updated["result"] == {"version": 2}
    row = node(child)
    assert (row.text, row.version, row.text_seq, row.last_seq) == ("after", 2, 2, 2)
    stored = operation(ops_world.map, 2)
    assert stored.inverse == {
        "kind": "node.update_text",
        "payload": {"node_id": child, "text": "before"},
    }
    assert stored.preimage["values"] == {"text": "before"}
    assert stored.preimage["stamps"] == {
        "before": {f"n:{child}:text": 1},
        "after": {f"n:{child}:text": 2},
    }

    undone = _undo_last(ops_world)
    row = node(child)
    assert undone["payload"] == {"node_id": child, "text": "before"}
    # Undo restores the value and the stamp, and counts as a change.
    assert (row.text, row.text_seq, row.version, row.last_seq) == ("before", 1, 3, 3)


def test_update_text_of_the_root_is_allowed(ops_world: OpsWorld) -> None:
    submit(
        ops_world.map,
        ops_world.editor,
        "node.update_text",
        {"node_id": str(ops_world.root.pk), "text": "Renamed root", "prev_version": 1},
    )

    assert node(ops_world.root.pk).text == "Renamed root"


def test_update_text_with_a_stale_version_returns_the_current_node(ops_world: OpsWorld) -> None:
    child = _child(ops_world, "now")
    payload = {"node_id": child, "text": "late", "prev_version": 7}

    error = _rejects(ops_world, "node.update_text", payload, Reason.VERSION_CONFLICT)

    current = error.extra["current"]
    assert current["id"] == child
    assert (current["text"], current["version"]) == ("now", 1)


def test_update_text_rejections(ops_world: OpsWorld, settings: Settings) -> None:
    gone = add_node(ops_world.root, "gone", deleted_at="2026-01-01T00:00:00Z", deleted_by_seq=1)
    other = make_map(ops_world.map.workspace, created_by=ops_world.owner, title="Other")
    _rejects(
        ops_world,
        "node.update_text",
        {"node_id": str(gone.pk), "text": "x", "prev_version": 1},
        Reason.NODE_DELETED,
    )
    _rejects(
        ops_world,
        "node.update_text",
        {"node_id": str(root_of(other).pk), "text": "x", "prev_version": 1},
        Reason.NOT_FOUND,
    )
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_NODE_TEXT_LENGTH": 2}
    _rejects(
        ops_world,
        "node.update_text",
        {"node_id": str(ops_world.root.pk), "text": "long", "prev_version": 1},
        Reason.LIMIT_EXCEEDED,
    )


# ---------------------------------------------------------------- node.update_style


def test_update_style_merges_and_inverts_with_null_for_absent_keys(ops_world: OpsWorld) -> None:
    child = str(
        create_node(ops_world.map, ops_world.editor, ops_world.root, style={"icon": "flag"})[
            "result"
        ]["node"]["id"]
    )

    updated = submit(
        ops_world.map,
        ops_world.editor,
        "node.update_style",
        {"node_id": child, "style_patch": {"color": "#112233", "icon": None}},
    )

    assert updated["result"] == {"style": {"color": "#112233"}, "version": 2}
    row = node(child)
    assert row.style == {"color": "#112233"}
    assert row.style_seqs == {"icon": 2, "color": 2}
    assert operation(ops_world.map, 2).inverse == {
        "kind": "node.update_style",
        "payload": {"node_id": child, "style_patch": {"color": None, "icon": "flag"}},
    }

    _undo_last(ops_world)
    row = node(child)
    assert row.style == {"icon": "flag"}
    assert row.style_seqs == {"icon": 1, "color": 0}


def test_update_style_is_last_writer_wins_without_a_version(ops_world: OpsWorld) -> None:
    child = _child(ops_world)
    for color in ("#000001", "#000002"):
        submit(
            ops_world.map,
            ops_world.other,
            "node.update_style",
            {"node_id": child, "style_patch": {"color": color}},
        )

    assert node(child).style == {"color": "#000002"}


def test_update_style_rejections(ops_world: OpsWorld, settings: Settings) -> None:
    gone = add_node(ops_world.root, "gone", deleted_at="2026-01-01T00:00:00Z", deleted_by_seq=1)
    _rejects(
        ops_world,
        "node.update_style",
        {"node_id": str(gone.pk), "style_patch": {"icon": "star"}},
        Reason.NODE_DELETED,
    )
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_STYLE_BYTES": 12}
    _rejects(
        ops_world,
        "node.update_style",
        {"node_id": str(ops_world.root.pk), "style_patch": {"color": "#aabbcc"}},
        Reason.LIMIT_EXCEEDED,
    )


# ---------------------------------------------------------------- node.move


def test_move_to_another_parent_and_back(ops_world: OpsWorld) -> None:
    left = _child(ops_world, "left")
    right = _child(ops_world, "right")
    leaf = _child(ops_world, "leaf", parent=node(left))
    before = logical_content(ops_world.map)

    moved = submit(
        ops_world.map,
        ops_world.editor,
        "node.move",
        {"node_id": leaf, "parent_id": right, "after_id": None},
    )

    assert moved["result"]["version"] == 2
    row = node(leaf)
    assert (str(row.parent_id), row.position, row.struct_seq) == (
        right,
        moved["result"]["position"],
        4,
    )
    assert operation(ops_world.map, 4).inverse == {
        "kind": "node.move",
        "payload": {"node_id": leaf, "parent_id": left, "after_id": None},
    }
    _undo_last(ops_world)
    assert logical_content(ops_world.map) == before
    assert node(leaf).struct_seq == 3


def test_move_within_the_parent_records_the_previous_anchor(ops_world: OpsWorld) -> None:
    first = _child(ops_world, "first")
    second = create_node(ops_world.map, ops_world.editor, ops_world.root, "2", after=first)
    second_id = second["result"]["node"]["id"]
    third = create_node(ops_world.map, ops_world.editor, ops_world.root, "3", after=second_id)
    third_id = third["result"]["node"]["id"]
    before = logical_content(ops_world.map)

    submit(
        ops_world.map,
        ops_world.editor,
        "node.move",
        {"node_id": second_id, "parent_id": str(ops_world.root.pk), "after_id": third_id},
    )

    order = logical_content(ops_world.map)["children"][str(ops_world.root.pk)]
    assert order == [first, third_id, second_id]
    assert operation(ops_world.map, 4).inverse["payload"]["after_id"] == first
    _undo_last(ops_world)
    assert logical_content(ops_world.map) == before


def test_move_rebalances_the_destination(ops_world: OpsWorld) -> None:
    low = add_node(ops_world.root, "low", position="V" + "0" * 62 + "1")
    add_node(ops_world.root, "high", position="V" + "0" * 62 + "2")
    holder = add_node(ops_world.root, "holder", position="z")
    leaf = add_node(holder, "leaf")

    moved = submit(
        ops_world.map,
        ops_world.editor,
        "node.move",
        {"node_id": str(leaf.pk), "parent_id": str(ops_world.root.pk), "after_id": str(low.pk)},
    )

    assert len(moved["result"]["rebalanced"]) == 3


def test_move_rejections(ops_world: OpsWorld, settings: Settings) -> None:
    child = add_node(ops_world.root, "child")
    grandchild = add_node(child, "grandchild")
    sibling = add_node(ops_world.root, "sibling")
    gone = add_node(ops_world.root, "gone", deleted_at="2026-01-01T00:00:00Z", deleted_by_seq=1)

    def move(node_id: object, parent_id: object, after_id: object = None) -> dict[str, Any]:
        return {
            "node_id": str(node_id),
            "parent_id": str(parent_id),
            "after_id": None if after_id is None else str(after_id),
        }

    _rejects(ops_world, "node.move", move(ops_world.root.pk, child.pk), Reason.ROOT_IMMUTABLE)
    _rejects(ops_world, "node.move", move(child.pk, grandchild.pk), Reason.CYCLE)
    _rejects(ops_world, "node.move", move(child.pk, child.pk), Reason.CYCLE)
    _rejects(ops_world, "node.move", move(child.pk, gone.pk), Reason.PARENT_DELETED)
    _rejects(ops_world, "node.move", move(child.pk, uuid.uuid7()), Reason.NOT_FOUND)
    _rejects(ops_world, "node.move", move(gone.pk, child.pk), Reason.NODE_DELETED)
    _rejects(
        ops_world,
        "node.move",
        move(sibling.pk, ops_world.root.pk, sibling.pk),
        Reason.INVALID_ANCHOR,
    )
    _rejects(
        ops_world,
        "node.move",
        move(sibling.pk, ops_world.root.pk, grandchild.pk),
        Reason.INVALID_ANCHOR,
    )
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_TREE_DEPTH": 3}
    error = _rejects(ops_world, "node.move", move(child.pk, sibling.pk), Reason.LIMIT_EXCEEDED)
    assert error.extra["limit"] == "MAX_TREE_DEPTH"


# ---------------------------------------------------------------- node.delete


def test_delete_marks_the_live_subtree_and_its_links(ops_world: OpsWorld) -> None:
    branch = add_node(ops_world.root, "branch")
    leaf = add_node(branch, "leaf")
    earlier = add_node(branch, "earlier", deleted_at="2026-01-01T00:00:00Z", deleted_by_seq=1)
    outside = add_node(ops_world.root, "outside")
    touching = add_link(outside, leaf)
    old_link = add_link(branch, outside, deleted_at="2026-01-01T00:00:00Z", deleted_by_seq=1)
    unrelated = add_link(ops_world.root, outside)
    ops_world.map.version = 1
    ops_world.map.save(update_fields=["version"])

    deleted = submit(
        ops_world.map,
        ops_world.editor,
        "node.delete",
        {"node_id": str(branch.pk), "base_seq": 1},
    )

    assert deleted["result"] == {
        "node_ids": [str(branch.pk), str(leaf.pk)],
        "link_ids": [str(touching.pk)],
    }
    for row_id in (branch.pk, leaf.pk):
        row = node(row_id)
        assert (row.deleted_by_seq, row.version, row.last_seq) == (2, 2, 2)
    assert node(earlier.pk).deleted_by_seq == 1
    assert Link.objects.get(pk=touching.pk).deleted_by_seq == 2
    assert Link.objects.get(pk=old_link.pk).deleted_by_seq == 1
    assert Link.objects.get(pk=unrelated.pk).deleted_at is None
    stored = operation(ops_world.map, 2)
    assert stored.inverse == {
        "kind": "node.restore",
        "payload": {"node_id": str(branch.pk), "deleted_by_seq": 2},
    }
    assert stored.preimage["values"] == {"anchor": None}


def test_delete_and_undo_restores_rows_links_and_order(ops_world: OpsWorld) -> None:
    first = _child(ops_world, "first")
    branch = create_node(ops_world.map, ops_world.editor, ops_world.root, "branch", after=first)
    branch_id = branch["result"]["node"]["id"]
    _child(ops_world, "leaf", parent=node(branch_id))
    submit(
        ops_world.map,
        ops_world.editor,
        "link.create",
        {"link_id": new_id(), "source_id": first, "target_id": branch_id, "label": None},
    )
    before = logical_content(ops_world.map)

    submit(
        ops_world.map,
        ops_world.editor,
        "node.delete",
        {"node_id": branch_id, "base_seq": version(ops_world.map)},
    )
    assert operation(ops_world.map, 5).preimage["values"] == {"anchor": first}
    restored = _undo_last(ops_world)

    assert restored["kind"] == "node.restore"
    assert restored["result"]["nodes"][0]["id"] == branch_id
    assert len(restored["result"]["nodes"]) == 2
    assert len(restored["result"]["links"]) == 1
    assert restored["result"]["skipped_links"] == []
    assert logical_content(ops_world.map) == before


def test_delete_rejections(ops_world: OpsWorld) -> None:
    _child(ops_world, "child")
    gone = add_node(ops_world.root, "gone", deleted_at="2026-01-01T00:00:00Z", deleted_by_seq=1)
    _rejects(
        ops_world,
        "node.delete",
        {"node_id": str(ops_world.root.pk), "base_seq": 1},
        Reason.ROOT_IMMUTABLE,
    )
    _rejects(
        ops_world, "node.delete", {"node_id": str(gone.pk), "base_seq": 1}, Reason.NODE_DELETED
    )
    _rejects(
        ops_world, "node.delete", {"node_id": str(uuid.uuid7()), "base_seq": 1}, Reason.NOT_FOUND
    )


@pytest.mark.parametrize("change", ["child created", "child edited", "link created", "link edited"])
def test_delete_with_a_subtree_changed_after_base_seq(ops_world: OpsWorld, change: str) -> None:
    branch = _child(ops_world, "branch")
    leaf = _child(ops_world, "leaf", parent=node(branch))
    link = new_id()
    submit(
        ops_world.map,
        ops_world.editor,
        "link.create",
        {"link_id": link, "source_id": str(ops_world.root.pk), "target_id": leaf, "label": "x"},
    )
    seen = version(ops_world.map)
    if change == "child created":
        _child(ops_world, "late", parent=node(leaf))
    elif change == "child edited":
        submit(
            ops_world.map,
            ops_world.other,
            "node.update_text",
            {"node_id": leaf, "text": "edited", "prev_version": 1},
        )
    elif change == "link created":
        submit(
            ops_world.map,
            ops_world.other,
            "link.create",
            {
                "link_id": new_id(),
                "source_id": leaf,
                "target_id": str(ops_world.root.pk),
                "label": None,
            },
        )
    else:
        submit(
            ops_world.map,
            ops_world.other,
            "link.update",
            {"link_id": link, "label": "y", "prev_version": 1},
        )

    _rejects(
        ops_world, "node.delete", {"node_id": branch, "base_seq": seen}, Reason.SUBTREE_CHANGED
    )


# ---------------------------------------------------------------- links


def test_link_create_update_delete_and_their_inverses(ops_world: OpsWorld) -> None:
    source = _child(ops_world, "source")
    target = _child(ops_world, "target")
    link = new_id()
    before = logical_content(ops_world.map)

    created = submit(
        ops_world.map,
        ops_world.editor,
        "link.create",
        {"link_id": link, "source_id": source, "target_id": target, "label": "first"},
    )
    assert created["result"]["link"] == {
        "id": link,
        "source_id": source,
        "target_id": target,
        "label": "first",
        "version": 1,
    }
    assert operation(ops_world.map, 3).inverse == {
        "kind": "link.delete",
        "payload": {"link_id": link},
    }
    updated = submit(
        ops_world.map,
        ops_world.editor,
        "link.update",
        {"link_id": link, "label": None, "prev_version": 1},
    )
    assert updated["result"] == {"version": 2}
    assert operation(ops_world.map, 4).inverse == {
        "kind": "link.update",
        "payload": {"link_id": link, "label": "first"},
    }
    deleted = submit(ops_world.map, ops_world.editor, "link.delete", {"link_id": link})
    assert deleted["result"] == {}
    assert operation(ops_world.map, 5).inverse == {
        "kind": "link.restore",
        "payload": {"link_id": link, "deleted_by_seq": 5},
    }
    row = Link.objects.get(pk=link)
    assert (row.deleted_by_seq, row.version, row.label_seq) == (5, 3, 4)

    restored = _undo_last(ops_world)
    assert restored["kind"] == "link.restore"
    assert restored["result"]["link"]["version"] == 4
    assert operation(ops_world.map, 6).inverse == {
        "kind": "link.delete",
        "payload": {"link_id": link},
    }
    undo(ops_world.map, ops_world.editor, 4)
    assert Link.objects.get(pk=link).label == "first"
    undo(ops_world.map, ops_world.editor, 3)
    assert logical_content(ops_world.map) == before


def test_a_deleted_pair_can_be_linked_again(ops_world: OpsWorld) -> None:
    source, target = _child(ops_world, "s"), _child(ops_world, "t")
    first = new_id()
    pair = {"source_id": source, "target_id": target, "label": None}
    submit(ops_world.map, ops_world.editor, "link.create", {"link_id": first, **pair})
    submit(ops_world.map, ops_world.editor, "link.delete", {"link_id": first})

    submit(ops_world.map, ops_world.editor, "link.create", {"link_id": new_id(), **pair})

    assert (
        Link.objects.filter(source_id=uuid.UUID(source), target_id=uuid.UUID(target)).count() == 2
    )


def test_link_rejections(ops_world: OpsWorld, settings: Settings) -> None:
    source, target = _child(ops_world, "s"), _child(ops_world, "t")
    gone = add_node(ops_world.root, "gone", deleted_at="2026-01-01T00:00:00Z", deleted_by_seq=1)
    other = make_map(ops_world.map.workspace, created_by=ops_world.owner, title="Other")
    live = new_id()
    submit(
        ops_world.map,
        ops_world.editor,
        "link.create",
        {"link_id": live, "source_id": source, "target_id": target, "label": None},
    )

    def create(source_id: object, target_id: object, **extra: Any) -> dict[str, Any]:  # noqa: ANN401
        payload = {"link_id": new_id(), "source_id": str(source_id), "target_id": str(target_id)}
        return payload | {"label": None} | extra

    _rejects(ops_world, "link.create", create(source, source), Reason.INVALID_PAYLOAD)
    _rejects(ops_world, "link.create", create(source, target), Reason.INVALID_PAYLOAD)
    _rejects(ops_world, "link.create", create(source, gone.pk), Reason.NODE_DELETED)
    _rejects(ops_world, "link.create", create(source, root_of(other).pk), Reason.NOT_FOUND)
    _rejects(
        ops_world, "link.create", create(target, source) | {"link_id": live}, Reason.INVALID_PAYLOAD
    )
    _rejects(
        ops_world,
        "link.update",
        {"link_id": live, "label": "x", "prev_version": 3},
        Reason.VERSION_CONFLICT,
    )
    _rejects(
        ops_world,
        "link.update",
        {"link_id": new_id(), "label": "x", "prev_version": 1},
        Reason.NOT_FOUND,
    )
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_LINK_LABEL_LENGTH": 2}
    _rejects(ops_world, "link.create", create(target, source, label="long"), Reason.LIMIT_EXCEEDED)
    _rejects(
        ops_world,
        "link.update",
        {"link_id": live, "label": "long", "prev_version": 1},
        Reason.LIMIT_EXCEEDED,
    )
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_LINKS_PER_MAP": 1}
    error = _rejects(ops_world, "link.create", create(target, source), Reason.LIMIT_EXCEEDED)
    assert error.extra["limit"] == "MAX_LINKS_PER_MAP"
    submit(ops_world.map, ops_world.editor, "link.delete", {"link_id": live})
    _rejects(ops_world, "link.delete", {"link_id": live}, Reason.NOT_FOUND)
    _rejects(
        ops_world,
        "link.update",
        {"link_id": live, "label": None, "prev_version": 2},
        Reason.NOT_FOUND,
    )


def test_link_version_conflict_returns_the_current_link(ops_world: OpsWorld) -> None:
    source, target = _child(ops_world, "s"), _child(ops_world, "t")
    link = new_id()
    submit(
        ops_world.map,
        ops_world.editor,
        "link.create",
        {"link_id": link, "source_id": source, "target_id": target, "label": "now"},
    )

    error = _rejects(
        ops_world,
        "link.update",
        {"link_id": link, "label": "x", "prev_version": 2},
        Reason.VERSION_CONFLICT,
    )

    assert error.extra["current"] == {
        "id": link,
        "source_id": source,
        "target_id": target,
        "label": "now",
        "version": 1,
    }


# ---------------------------------------------------------------- map.update_settings


def test_update_settings_merges_and_inverts(ops_world: OpsWorld, settings: Settings) -> None:
    submit(
        ops_world.map,
        ops_world.editor,
        "map.update_settings",
        {"settings_patch": {"layout": "radial"}},
    )

    changed = submit(
        ops_world.map,
        ops_world.editor,
        "map.update_settings",
        {"settings_patch": {"layout": None, "theme": "iris"}},
    )

    assert changed["result"] == {"settings": {"theme": "iris"}}
    current = Map.objects.get(pk=ops_world.map.pk)
    assert current.settings == {"theme": "iris"}
    assert current.settings_seqs == {"layout": 2, "theme": 2}
    assert operation(ops_world.map, 2).inverse == {
        "kind": "map.update_settings",
        "payload": {"settings_patch": {"layout": "radial", "theme": None}},
    }
    _undo_last(ops_world)
    current = Map.objects.get(pk=ops_world.map.pk)
    assert current.settings == {"layout": "radial"}
    assert current.settings_seqs == {"layout": 1, "theme": 0}

    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_SETTINGS_BYTES": 10}
    _rejects(
        ops_world,
        "map.update_settings",
        {"settings_patch": {"theme": "orchid"}},
        Reason.LIMIT_EXCEEDED,
    )
