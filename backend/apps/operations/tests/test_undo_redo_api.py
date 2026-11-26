"""User-facing undo and redo through the REST API (specification 4.5, 7).

Covers the 100-entry cap (the 101st entry is ineligible), consecutive undos,
redo and its invalidation, interleaved actors, nested and repeated deletes,
and every ``UNDO_CONFLICT`` sub-reason.
"""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING, Any

import pytest

from apps.maps import services as map_services
from apps.maps.errors import InvalidAnchor
from apps.maps.models import Node
from apps.operations.models import Operation
from apps.operations.tests.helpers import logical_content, new_id, next_client_seq
from apps.operations.throttles import OperationThrottle
from apps.workspaces.tests.helpers import auth

if TYPE_CHECKING:
    from pytest_django.fixtures import Settings
    from rest_framework.test import APIClient

    from apps.accounts.models import User
    from apps.maps.models import Map
    from apps.operations.tests.conftest import OpsWorld


@pytest.fixture(autouse=True)
def _generous_throttle(monkeypatch: pytest.MonkeyPatch) -> None:
    rates = {**OperationThrottle.THROTTLE_RATES, "operations": "100000/1s"}
    monkeypatch.setattr(OperationThrottle, "THROTTLE_RATES", rates)


class Editor:
    """One actor's API session on one map (a fixed client id, increasing client_seq)."""

    def __init__(self, client: APIClient, user: User, target: Map) -> None:
        self.client = client
        self.user = user
        self.map = target
        self.client_id = str(uuid.uuid4())

    def _post(self, suffix: str, body: dict[str, Any]) -> Any:  # noqa: ANN401
        body = {"client_id": self.client_id, "client_seq": next_client_seq(), **body}
        return self.client.post(f"/api/v1/maps/{self.map.pk}/{suffix}", body, **auth(self.user))

    def op(self, kind: str, payload: dict[str, Any]) -> dict[str, Any]:
        response = self._post("operations/", {"kind": kind, "payload": payload})
        assert response.status_code == 201, response.content
        return response.json()  # type: ignore[no-any-return]

    def create(self, parent: object, text: str = "", after: object = None) -> str:
        payload = {"node_id": new_id(), "parent_id": str(parent), "text": text, "style": {}}
        created = self.op(
            "node.create", payload | {"after_id": None if after is None else str(after)}
        )
        return str(created["result"]["node"]["id"])

    def text(self, node_id: str, text: str) -> dict[str, Any]:
        version = Node.objects.values_list("version", flat=True).get(pk=node_id)
        return self.op(
            "node.update_text", {"node_id": str(node_id), "text": text, "prev_version": version}
        )

    def move(self, node_id: object, parent: object, after: object = None) -> dict[str, Any]:
        after_id = None if after is None else str(after)
        return self.op(
            "node.move", {"node_id": str(node_id), "parent_id": str(parent), "after_id": after_id}
        )

    def delete(self, node_id: object) -> dict[str, Any]:
        base = type(self.map).objects.values_list("version", flat=True).get(pk=self.map.pk)
        return self.op("node.delete", {"node_id": str(node_id), "base_seq": base})

    def undo_response(self, expected: int) -> Any:  # noqa: ANN401
        return self._post("undo/", {"expected_target_seq": expected})

    def redo_response(self, expected: int) -> Any:  # noqa: ANN401
        return self._post("redo/", {"expected_target_seq": expected})

    def undo(self, expected: int) -> dict[str, Any]:
        response = self.undo_response(expected)
        assert response.status_code == 201, response.content
        assert response.json()["undo_of_seq"] == expected
        return response.json()  # type: ignore[no-any-return]

    def redo(self, expected: int) -> dict[str, Any]:
        response = self.redo_response(expected)
        assert response.status_code == 201, response.content
        assert response.json()["redo_of_seq"] == expected
        return response.json()  # type: ignore[no-any-return]


def _conflict(response: Any, sub_reason: str) -> dict[str, Any]:  # noqa: ANN401
    assert response.status_code == 409, response.content
    body: dict[str, Any] = response.json()
    assert body["reason"] == "UNDO_CONFLICT"
    assert body["detail"] == sub_reason
    return body


@pytest.fixture
def editor(api_client: APIClient, ops_world: OpsWorld) -> Editor:
    return Editor(api_client, ops_world.editor, ops_world.map)


@pytest.fixture
def other(ops_world: OpsWorld) -> Editor:
    from rest_framework.test import APIClient  # noqa: PLC0415 - a second, separate client

    return Editor(APIClient(), ops_world.other, ops_world.map)


# ---------------------------------------------------------------- the cap


def test_undo_reaches_back_100_entries_and_not_the_101st(
    editor: Editor, ops_world: OpsWorld
) -> None:
    start = logical_content(ops_world.map)
    first = editor.create(ops_world.root.pk, "0")
    after_first = logical_content(ops_world.map)
    for index in range(1, 101):
        editor.create(ops_world.root.pk, str(index), after=first if index == 1 else None)
    assert Operation.objects.filter(map=ops_world.map).count() == 101

    for seq in range(101, 1, -1):
        editor.undo(seq)

    assert logical_content(ops_world.map) == after_first
    response = editor.undo_response(1)
    assert response.status_code == 404
    assert response.json()["reason"] == "NOTHING_TO_UNDO"
    assert logical_content(ops_world.map) != start

    # Redo walks the undos back, newest undo first.
    editor.redo(201)
    editor.redo(200)
    assert len(logical_content(ops_world.map)["nodes"]) == 4


def test_consecutive_undos_of_edits_to_one_node(editor: Editor, ops_world: OpsWorld) -> None:
    node_id = editor.create(ops_world.root.pk, "v0")
    for text in ("v1", "v2", "v3"):
        editor.text(node_id, text)

    for seq, text in ((4, "v2"), (3, "v1"), (2, "v0")):
        editor.undo(seq)
        assert Node.objects.get(pk=node_id).text == text
    assert Node.objects.get(pk=node_id).text_seq == 1
    editor.undo(1)
    assert Node.objects.get(pk=node_id).deleted_at is not None


def test_redo_reinstates_and_a_new_operation_clears_the_chain(
    editor: Editor, ops_world: OpsWorld
) -> None:
    node_id = editor.create(ops_world.root.pk, "a")
    editor.text(node_id, "b")
    editor.undo(2)
    redone = editor.redo(3)

    assert redone["kind"] == "node.update_text"
    assert redone["payload"] == {"node_id": node_id, "text": "b"}
    row = Node.objects.get(pk=node_id)
    assert (row.text, row.text_seq) == ("b", 2)
    # The redo is itself undoable.
    editor.undo(4)
    assert Node.objects.get(pk=node_id).text == "a"

    editor.text(node_id, "c")
    response = editor.redo_response(5)
    assert response.status_code == 404
    assert response.json()["reason"] == "NOTHING_TO_UNDO"


def test_undo_and_redo_are_idempotent_per_submission(editor: Editor, ops_world: OpsWorld) -> None:
    editor.create(ops_world.root.pk, "a")
    body = {
        "client_id": editor.client_id,
        "client_seq": next_client_seq(),
        "expected_target_seq": 1,
    }
    url = f"/api/v1/maps/{ops_world.map.pk}/undo/"

    first = editor.client.post(url, body, **auth(editor.user))
    again = editor.client.post(url, body, **auth(editor.user))
    changed = editor.client.post(url, body | {"expected_target_seq": 2}, **auth(editor.user))

    assert (first.status_code, again.status_code) == (201, 200)
    assert first.json() == again.json()
    assert changed.status_code == 409
    assert changed.json()["reason"] == "IDEMPOTENCY_MISMATCH"
    assert Operation.objects.filter(map=ops_world.map).count() == 2


# ---------------------------------------------------------------- interleaving


def test_interleaved_actors_keep_separate_stacks(
    editor: Editor, other: Editor, ops_world: OpsWorld
) -> None:
    mine = editor.create(ops_world.root.pk, "mine")
    theirs = other.create(ops_world.root.pk, "theirs")
    editor.text(mine, "mine 2")
    other.text(theirs, "theirs 2")
    editor.text(mine, "mine 3")

    editor.undo(5)
    editor.undo(3)
    assert Node.objects.get(pk=mine).text == "mine"
    assert Node.objects.get(pk=theirs).text == "theirs 2"
    other.undo(4)
    assert Node.objects.get(pk=theirs).text == "theirs"
    # Each actor redoes only their own undos.
    other.redo(8)
    editor.redo(7)
    assert Node.objects.get(pk=mine).text == "mine 2"
    assert Node.objects.get(pk=theirs).text == "theirs 2"


def test_target_changed_when_the_expected_target_is_not_the_latest(
    editor: Editor, ops_world: OpsWorld
) -> None:
    editor.create(ops_world.root.pk, "a")
    editor.create(ops_world.root.pk, "b")

    _conflict(editor.undo_response(1), "TARGET_CHANGED")
    assert editor.redo_response(1).json()["reason"] == "NOTHING_TO_UNDO"
    editor.undo(2)
    _conflict(editor.redo_response(1), "TARGET_CHANGED")
    editor.redo(3)


# ---------------------------------------------------------------- nested and repeated deletes


def _tree(editor: Editor, ops_world: OpsWorld) -> tuple[str, str]:
    parent = editor.create(ops_world.root.pk, "parent")
    child = editor.create(parent, "child")
    editor.create(child, "grandchild")
    return parent, child


def test_child_then_ancestor_deleted_by_one_actor(editor: Editor, ops_world: OpsWorld) -> None:
    parent, child = _tree(editor, ops_world)
    before = logical_content(ops_world.map)
    editor.delete(child)
    editor.delete(parent)

    restored = editor.undo(5)
    assert [n["id"] for n in restored["result"]["nodes"]] == [parent]
    editor.undo(4)
    assert logical_content(ops_world.map) == before


@pytest.mark.parametrize("ancestor_first", [True, False])
def test_child_and_ancestor_deleted_by_two_actors_undone_in_both_orders(
    editor: Editor,
    other: Editor,
    ops_world: OpsWorld,
    ancestor_first: bool,  # noqa: FBT001
) -> None:
    parent, child = _tree(editor, ops_world)
    before = logical_content(ops_world.map)
    editor.delete(child)
    other.delete(parent)

    if ancestor_first:
        other.undo(5)
        assert Node.objects.get(pk=child).deleted_by_seq == 4
        editor.undo(4)
    else:
        body = _conflict(editor.undo_response(4), "PARENT_DELETED")
        assert set(body) >= {"type", "status", "reason", "detail"}
        other.undo(5)
        editor.undo(4)
    assert logical_content(ops_world.map) == before


def test_a_re_delete_assigns_a_new_marker(
    editor: Editor, other: Editor, ops_world: OpsWorld
) -> None:
    node_id = editor.create(ops_world.root.pk, "n")
    editor.delete(node_id)
    editor.undo(2)
    other.delete(node_id)
    assert Node.objects.get(pk=node_id).deleted_by_seq == 4

    # Redo of the editor's restore would delete a node that is already deleted.
    _conflict(editor.redo_response(3), "FIELD_CHANGED")
    other.undo(4)
    redone = editor.redo(3)
    assert redone["kind"] == "node.delete"
    assert Node.objects.get(pk=node_id).deleted_by_seq == 6
    restored = editor.undo(6)
    assert restored["payload"] == {"node_id": node_id, "deleted_by_seq": 6}
    assert Node.objects.get(pk=node_id).deleted_at is None


def test_restore_skips_links_whose_endpoint_is_gone(
    editor: Editor, other: Editor, ops_world: OpsWorld
) -> None:
    branch = editor.create(ops_world.root.pk, "branch")
    outside = other.create(ops_world.root.pk, "outside")
    link = new_id()
    editor.op(
        "link.create", {"link_id": link, "source_id": branch, "target_id": outside, "label": None}
    )
    editor.delete(branch)
    other.delete(outside)

    restored = editor.undo(4)

    assert restored["result"]["links"] == []
    assert restored["result"]["skipped_links"] == [link]


# ---------------------------------------------------------------- sub-reasons


def test_field_changed_by_another_actor(editor: Editor, other: Editor, ops_world: OpsWorld) -> None:
    node_id = editor.create(ops_world.root.pk, "a")
    editor.text(node_id, "mine")
    other.text(node_id, "theirs")

    _conflict(editor.undo_response(2), "FIELD_CHANGED")
    assert Node.objects.get(pk=node_id).text == "theirs"


def test_style_keys_conflict_only_on_the_keys_the_target_wrote(
    editor: Editor, other: Editor, ops_world: OpsWorld
) -> None:
    node_id = editor.create(ops_world.root.pk, "a")
    editor.op("node.update_style", {"node_id": node_id, "style_patch": {"color": "#000001"}})
    other.op("node.update_style", {"node_id": node_id, "style_patch": {"icon": "star"}})
    editor.undo(2)
    assert Node.objects.get(pk=node_id).style == {"icon": "star"}

    editor.op("node.update_style", {"node_id": node_id, "style_patch": {"icon": "flag"}})
    other.op("node.update_style", {"node_id": node_id, "style_patch": {"icon": "heart"}})
    _conflict(editor.undo_response(5), "FIELD_CHANGED")


def test_redo_field_changed(editor: Editor, other: Editor, ops_world: OpsWorld) -> None:
    node_id = editor.create(ops_world.root.pk, "a")
    editor.text(node_id, "b")
    editor.undo(2)
    other.text(node_id, "c")

    _conflict(editor.redo_response(3), "FIELD_CHANGED")


def test_subtree_changed(editor: Editor, other: Editor, ops_world: OpsWorld) -> None:
    node_id = editor.create(ops_world.root.pk, "mine")
    other.create(node_id, "their child")

    _conflict(editor.undo_response(1), "SUBTREE_CHANGED")


def test_parent_deleted_on_move_undo(editor: Editor, other: Editor, ops_world: OpsWorld) -> None:
    left = other.create(ops_world.root.pk, "left")
    right = other.create(ops_world.root.pk, "right")
    leaf = other.create(left, "leaf")
    editor.move(leaf, right)
    other.delete(left)

    _conflict(editor.undo_response(4), "PARENT_DELETED")


def test_cycle(editor: Editor, other: Editor, ops_world: OpsWorld) -> None:
    holder = other.create(ops_world.root.pk, "holder")
    mover = other.create(holder, "mover")
    editor.move(mover, ops_world.root.pk)
    other.move(holder, mover)

    _conflict(editor.undo_response(3), "CYCLE")


def test_invalid_anchor_from_placement(
    editor: Editor, ops_world: OpsWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    holder = editor.create(ops_world.root.pk, "holder")
    mover = editor.create(ops_world.root.pk, "mover")
    editor.move(mover, holder)

    def refuse(**_: Any) -> map_services.NodePlacement:  # noqa: ANN401
        raise InvalidAnchor

    monkeypatch.setattr(map_services, "place_node", refuse)
    _conflict(editor.undo_response(3), "INVALID_ANCHOR")


def test_anchor_that_moved_away_falls_back_to_the_first_position(
    editor: Editor, other: Editor, ops_world: OpsWorld
) -> None:
    first = other.create(ops_world.root.pk, "first")
    second = other.create(ops_world.root.pk, "second", after=first)
    holder = other.create(ops_world.root.pk, "holder", after=second)
    editor.move(second, holder)
    other.move(first, holder)

    editor.undo(4)

    order = logical_content(ops_world.map)["children"][str(ops_world.root.pk)]
    assert order == [second, holder]


def test_limit_exceeded_on_restore(
    editor: Editor, other: Editor, ops_world: OpsWorld, settings: Settings
) -> None:
    branch = editor.create(ops_world.root.pk, "branch")
    editor.create(branch, "leaf")
    editor.delete(branch)
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_NODES_PER_MAP": 3}
    other.create(ops_world.root.pk, "a")
    other.create(ops_world.root.pk, "b")

    body = _conflict(editor.undo_response(3), "LIMIT_EXCEEDED")
    assert (body["limit"], body["maximum"]) == ("MAX_NODES_PER_MAP", 3)


def test_nothing_to_undo_for_a_new_actor(editor: Editor) -> None:
    response = editor.undo_response(1)

    assert response.status_code == 404
    assert response.json()["reason"] == "NOTHING_TO_UNDO"


def test_undo_body_is_validated(editor: Editor) -> None:
    response = editor.client.post(
        f"/api/v1/maps/{editor.map.pk}/undo/",
        {"client_id": "nope", "client_seq": 0},
        **auth(editor.user),
    )

    assert response.status_code == 422
    body = response.json()
    assert body["reason"] == "INVALID_PAYLOAD"
    assert set(body["errors"]) == {"client_id", "client_seq", "expected_target_seq"}
