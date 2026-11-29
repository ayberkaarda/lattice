"""Regressions from the phase 3 review: ownership of deletes, base_seq, ids, limits, cost.

Each test reproduces the exact sequence of a review finding.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any

import pytest
from django.utils import timezone

from apps.maps.models import Link, Node
from apps.maps.tests.factories import add_link, add_node, make_map, root_of
from apps.operations.errors import UndoConflict
from apps.operations.models import Operation
from apps.operations.schemas import UndoConflictReason
from apps.operations.tests.helpers import (
    create_node,
    new_id,
    node,
    redo,
    submit,
    undo,
    version,
)
from apps.operations.throttles import OperationThrottle
from apps.workspaces.tests.helpers import auth
from common.exceptions import DomainError, Reason

if TYPE_CHECKING:
    from pytest_django.fixtures import Settings
    from rest_framework.test import APIClient

    from apps.operations.tests.conftest import OpsWorld


@pytest.fixture(autouse=True)
def _generous_throttle(monkeypatch: pytest.MonkeyPatch) -> None:
    rates = {**OperationThrottle.THROTTLE_RATES, "operations": "100000/1s"}
    monkeypatch.setattr(OperationThrottle, "THROTTLE_RATES", rates)


def _unchanged_conflict(world: OpsWorld, action: Any, sub_reason: UndoConflictReason) -> None:  # noqa: ANN401
    before = (version(world.map), Operation.objects.filter(map=world.map).count())
    with pytest.raises(UndoConflict) as caught:
        action()
    assert caught.value.sub_reason is sub_reason
    assert (version(world.map), Operation.objects.filter(map=world.map).count()) == before


def _delete(world: OpsWorld, actor: Any, node_id: object) -> dict[str, Any]:  # noqa: ANN401
    payload = {"node_id": str(node_id), "base_seq": version(world.map)}
    return submit(world.map, actor, "node.delete", payload)


# ---------------------------------------------------------------- finding 1


def test_redo_of_a_link_restore_does_not_delete_a_label_edited_since(ops_world: OpsWorld) -> None:
    w = ops_world
    source = create_node(w.map, w.editor, w.root, "s")["result"]["node"]["id"]
    target = create_node(w.map, w.editor, w.root, "t")["result"]["node"]["id"]
    link = new_id()
    submit(
        w.map,
        w.editor,
        "link.create",
        {"link_id": link, "source_id": source, "target_id": target, "label": "a"},
    )
    deleted = submit(w.map, w.editor, "link.delete", {"link_id": link})
    restored = undo(w.map, w.editor, deleted["seq"])
    submit(w.map, w.other, "link.update", {"link_id": link, "label": "theirs", "prev_version": 3})

    _unchanged_conflict(
        w, lambda: redo(w.map, w.editor, restored["seq"]), UndoConflictReason.FIELD_CHANGED
    )
    row = Link.objects.get(pk=link)
    assert (row.deleted_at, row.label) == (None, "theirs")


def test_redo_of_a_node_restore_does_not_delete_text_edited_since(ops_world: OpsWorld) -> None:
    w = ops_world
    branch = create_node(w.map, w.editor, w.root, "b")["result"]["node"]["id"]
    deleted = _delete(w, w.editor, branch)
    restored = undo(w.map, w.editor, deleted["seq"])
    submit(
        w.map, w.other, "node.update_text", {"node_id": branch, "text": "theirs", "prev_version": 3}
    )

    _unchanged_conflict(
        w, lambda: redo(w.map, w.editor, restored["seq"]), UndoConflictReason.FIELD_CHANGED
    )
    assert node(branch).deleted_at is None


# ---------------------------------------------------------------- finding 2


def test_redo_does_not_delete_a_child_another_actor_restored(ops_world: OpsWorld) -> None:
    w = ops_world
    parent = add_node(w.root, "P")
    child = add_node(parent, "C")
    child_deleted = _delete(w, w.other, child.pk)
    parent_deleted = _delete(w, w.editor, parent.pk)
    parent_restored = undo(w.map, w.editor, parent_deleted["seq"])
    undo(w.map, w.other, child_deleted["seq"])

    _unchanged_conflict(
        w, lambda: redo(w.map, w.editor, parent_restored["seq"]), UndoConflictReason.SUBTREE_CHANGED
    )
    assert node(child.pk).deleted_at is None
    assert node(parent.pk).deleted_at is None


def test_redo_does_not_delete_a_link_another_actor_restored(ops_world: OpsWorld) -> None:
    w = ops_world
    parent = add_node(w.root, "P")
    outside = add_node(w.root, "X")
    link = add_link(parent, outside, label="L")
    link_deleted = submit(w.map, w.other, "link.delete", {"link_id": str(link.pk)})
    parent_deleted = _delete(w, w.editor, parent.pk)
    parent_restored = undo(w.map, w.editor, parent_deleted["seq"])
    undo(w.map, w.other, link_deleted["seq"])

    _unchanged_conflict(
        w, lambda: redo(w.map, w.editor, parent_restored["seq"]), UndoConflictReason.SUBTREE_CHANGED
    )
    assert Link.objects.get(pk=link.pk).deleted_at is None


def test_redo_after_another_actor_deleted_a_restored_child(ops_world: OpsWorld) -> None:
    w = ops_world
    parent = add_node(w.root, "P")
    child = add_node(parent, "C")
    parent_deleted = _delete(w, w.editor, parent.pk)
    parent_restored = undo(w.map, w.editor, parent_deleted["seq"])
    _delete(w, w.other, child.pk)

    _unchanged_conflict(
        w, lambda: redo(w.map, w.editor, parent_restored["seq"]), UndoConflictReason.SUBTREE_CHANGED
    )


def test_own_redo_cycle_still_applies(ops_world: OpsWorld) -> None:
    w = ops_world
    parent = add_node(w.root, "P")
    add_node(parent, "C")
    parent_deleted = _delete(w, w.editor, parent.pk)
    restored = undo(w.map, w.editor, parent_deleted["seq"])
    again = redo(w.map, w.editor, restored["seq"])

    assert sorted(again["result"]["node_ids"]) == sorted(
        n["id"] for n in restored["result"]["nodes"]
    )
    undo(w.map, w.editor, again["seq"])
    assert Node.objects.filter(map=w.map, deleted_at__isnull=True).count() == 3


# ---------------------------------------------------------------- finding 5


def test_base_seq_zero_deletes_copied_rows_on_a_new_map(ops_world: OpsWorld) -> None:
    child = add_node(ops_world.root, "copied")
    assert version(ops_world.map) == 0

    deleted = submit(
        ops_world.map, ops_world.editor, "node.delete", {"node_id": str(child.pk), "base_seq": 0}
    )

    assert deleted["result"]["node_ids"] == [str(child.pk)]


def test_base_seq_ahead_of_the_map_is_invalid(ops_world: OpsWorld) -> None:
    child = create_node(ops_world.map, ops_world.editor, ops_world.root)["result"]["node"]["id"]

    with pytest.raises(DomainError) as caught:
        submit(ops_world.map, ops_world.editor, "node.delete", {"node_id": child, "base_seq": 2})
    assert caught.value.reason == Reason.INVALID_PAYLOAD
    assert node(child).deleted_at is None


# ---------------------------------------------------------------- finding 6


def _uuid7_at(moment: datetime) -> uuid.UUID:
    millis = int(moment.timestamp() * 1000)
    value = (millis << 80) | (0x7 << 76) | (0x2 << 62) | (uuid.uuid4().int & ((1 << 62) - 1))
    return uuid.UUID(int=value)


def _create_body(world: OpsWorld, node_id: uuid.UUID) -> dict[str, Any]:
    return {
        "client_id": str(uuid.uuid4()),
        "client_seq": 1,
        "kind": "node.create",
        "payload": {
            "node_id": str(node_id),
            "parent_id": str(world.root.pk),
            "after_id": None,
            "text": "",
            "style": {},
        },
    }


def _problem(api_client: APIClient, world: OpsWorld, node_id: uuid.UUID) -> dict[str, Any]:
    response = api_client.post(
        f"/api/v1/maps/{world.map.pk}/operations/",
        _create_body(world, node_id),
        **auth(world.editor),
    )
    assert response.status_code == 422, response.content
    body: dict[str, Any] = response.json()
    del body["instance"]
    return body


def test_old_ids_get_one_answer_whether_or_not_they_exist(
    api_client: APIClient, ops_world: OpsWorld
) -> None:
    old = timezone.now() - timedelta(days=3)
    other = make_map(ops_world.map.workspace, created_by=ops_world.owner, title="Other")
    taken = add_node(root_of(other), "secret", id=_uuid7_at(old))

    existing = _problem(api_client, ops_world, taken.pk)
    unknown = _problem(api_client, ops_world, _uuid7_at(old))
    future = _problem(api_client, ops_world, _uuid7_at(timezone.now() + timedelta(hours=1)))

    assert existing == unknown == future
    assert existing["reason"] == "INVALID_PAYLOAD"


def test_a_known_fresh_id_taken_elsewhere_is_observable_as_taken(
    api_client: APIClient, ops_world: OpsWorld
) -> None:
    # Documented residual risk: for an id minted within the freshness window
    # that the caller already knows, occupancy in any map is observable. With
    # the same invalid parent, a taken fresh id fails on the id and an unused
    # fresh id fails on the parent. Guessing a fresh unknown id is infeasible.
    other = make_map(ops_world.map.workspace, created_by=ops_world.owner, title="Other")
    taken = add_node(root_of(other), "secret")
    missing_parent = uuid.uuid7()

    def problem(node_id: uuid.UUID) -> dict[str, Any]:
        body = _create_body(ops_world, node_id)
        body["payload"]["parent_id"] = str(missing_parent)
        response = api_client.post(
            f"/api/v1/maps/{ops_world.map.pk}/operations/", body, **auth(ops_world.editor)
        )
        return {"status": response.status_code, **response.json()}

    occupied = problem(taken.pk)
    unused = problem(uuid.uuid7())

    assert (occupied["status"], occupied["reason"]) == (422, "INVALID_PAYLOAD")
    assert occupied["detail"] == "The id is not available."
    assert (unused["status"], unused["reason"]) == (404, "NOT_FOUND")
    assert "secret" not in str(occupied)


def test_old_link_ids_are_rejected(ops_world: OpsWorld) -> None:
    a = create_node(ops_world.map, ops_world.editor, ops_world.root)["result"]["node"]["id"]
    payload = {
        "link_id": str(_uuid7_at(timezone.now() - timedelta(days=2))),
        "source_id": a,
        "target_id": str(ops_world.root.pk),
        "label": None,
    }

    with pytest.raises(DomainError) as caught:
        submit(ops_world.map, ops_world.editor, "link.create", payload)
    assert caught.value.reason == Reason.INVALID_PAYLOAD


def test_the_freshness_window_is_configurable(ops_world: OpsWorld, settings: Settings) -> None:
    settings.LATTICE_OPERATION_ID_MAX_AGE_SECONDS = 10 * 86_400
    node_id = _uuid7_at(timezone.now() - timedelta(days=3))
    payload = {"node_id": str(node_id), "parent_id": str(ops_world.root.pk), "after_id": None}

    submit(ops_world.map, ops_world.editor, "node.create", payload | {"text": "", "style": {}})

    assert Node.objects.filter(pk=node_id).exists()


# ---------------------------------------------------------------- finding 8


def test_restoring_many_links_does_no_pairwise_comparisons(
    ops_world: OpsWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    hub = add_node(ops_world.root, "hub")
    spokes = Node.objects.bulk_create(
        [
            Node(map=ops_world.map, parent=ops_world.root, position=f"z{i:03d}1", text="")
            for i in range(300)
        ]
    )
    Link.objects.bulk_create(
        [Link(map=ops_world.map, source=hub, target=spoke) for spoke in spokes]
    )
    deleted = _delete(ops_world, ops_world.editor, hub.pk)
    calls = 0
    real = Link.__eq__

    def counting(self: Link, other: object) -> bool:
        nonlocal calls
        calls += 1
        return real(self, other)

    monkeypatch.setattr(Link, "__eq__", counting)
    restored = undo(ops_world.map, ops_world.editor, deleted["seq"])

    assert len(restored["result"]["links"]) == 300
    assert calls < 300


# ---------------------------------------------------------------- finding 9


def _rows_read(action: Any) -> int:  # noqa: ANN401
    """Run ``action`` and count the rows its node and link reads return.

    Every SELECT (and recursive CTE) on maps_node / maps_link is counted by
    running it as a count subquery right before it executes, in the same
    transaction, so the number reflects what the statement really returns.
    """
    from django.db import connection  # noqa: PLC0415

    total = 0

    def counting(execute: Any, sql: str, params: Any, many: bool, context: Any) -> Any:  # noqa: ANN401, FBT001
        nonlocal total
        head = sql.lstrip().upper()
        if (
            head.startswith(("SELECT", "WITH"))
            and ("maps_node" in sql or "maps_link" in sql)
            and " FOR " not in head
        ):
            with context["connection"].connection.cursor() as raw:
                # The ORM's own statement, wrapped in a count.
                counted = f"SELECT count(*) FROM ({sql}) AS counted"  # noqa: S608
                raw.execute(counted, params)
                total += raw.fetchone()[0]
        return execute(sql, params, many, context)

    with connection.execute_wrapper(counting):
        action()
    return total


def test_restore_reads_do_not_grow_with_older_tombstones(ops_world: OpsWorld) -> None:
    other = make_map(ops_world.map.workspace, created_by=ops_world.owner, title="Old history")
    reads = []
    for target, history in ((ops_world.map, 0), (other, 200)):
        branch = add_node(root_of(target), "branch")
        leaf = add_node(branch, "leaf")
        add_link(leaf, root_of(target))
        for index in range(history):
            old = add_node(branch, str(index), deleted_at=timezone.now(), deleted_by_seq=1)
            add_link(old, leaf, deleted_at=timezone.now(), deleted_by_seq=1)
        target.version = 1
        target.save(update_fields=["version"])
        deleted = submit(
            target, ops_world.editor, "node.delete", {"node_id": str(branch.pk), "base_seq": 1}
        )
        reads.append(_rows_read(lambda t=target, d=deleted: undo(t, ops_world.editor, d["seq"])))

    assert reads[0] == reads[1], reads
    assert reads[0] > 0


# ---------------------------------------------------------------- finding 10


@pytest.mark.parametrize(
    ("kind", "build", "limit"),
    [
        ("node.create", "text", "MAX_NODE_TEXT_LENGTH"),
        ("link.create", "label", "MAX_LINK_LABEL_LENGTH"),
    ],
)
def test_over_the_contract_ceiling_is_limit_exceeded(
    api_client: APIClient, ops_world: OpsWorld, kind: str, build: str, limit: str
) -> None:
    a = create_node(ops_world.map, ops_world.editor, ops_world.root)["result"]["node"]["id"]
    if build == "text":
        payload: dict[str, Any] = {
            "node_id": new_id(),
            "parent_id": str(ops_world.root.pk),
            "after_id": None,
            "text": "x" * 2001,
            "style": {},
        }
    else:
        payload = {
            "link_id": new_id(),
            "source_id": a,
            "target_id": str(ops_world.root.pk),
            "label": "y" * 201,
        }
    body = {"client_id": str(uuid.uuid4()), "client_seq": 1, "kind": kind, "payload": payload}

    response = api_client.post(
        f"/api/v1/maps/{ops_world.map.pk}/operations/", body, **auth(ops_world.editor)
    )

    problem = response.json()
    assert problem["reason"] == "LIMIT_EXCEEDED", problem
    assert problem["limit"] == limit


def test_undo_restores_content_longer_than_a_lowered_limit(
    ops_world: OpsWorld, settings: Settings
) -> None:
    w = ops_world
    node_id = create_node(w.map, w.editor, w.root, "a long original text")["result"]["node"]["id"]
    edited = submit(
        w.map, w.editor, "node.update_text", {"node_id": node_id, "text": "s", "prev_version": 1}
    )
    link = new_id()
    submit(
        w.map,
        w.editor,
        "link.create",
        {
            "link_id": link,
            "source_id": node_id,
            "target_id": str(w.root.pk),
            "label": "a long label",
        },
    )
    link_deleted = submit(w.map, w.editor, "link.delete", {"link_id": link})
    deleted = _delete(w, w.editor, node_id)
    settings.LATTICE_LIMITS = {
        **settings.LATTICE_LIMITS,
        "MAX_NODE_TEXT_LENGTH": 3,
        "MAX_LINK_LABEL_LENGTH": 3,
        "MAX_STYLE_BYTES": 2,
    }

    undo(w.map, w.editor, deleted["seq"])
    undo(w.map, w.editor, link_deleted["seq"])
    undo(w.map, w.editor, link_deleted["seq"] - 1)
    undo(w.map, w.editor, edited["seq"])

    assert node(node_id).text == "a long original text"
    # New input is still bound by the lowered limit.
    with pytest.raises(DomainError) as caught:
        submit(
            w.map,
            w.editor,
            "node.update_text",
            {"node_id": node_id, "text": "four", "prev_version": node(node_id).version},
        )
    assert caught.value.reason == Reason.LIMIT_EXCEEDED


# ---------------------------------------------------------------- contract rules


def test_position_keys_follow_the_canonical_key_rule() -> None:
    from pydantic import ValidationError  # noqa: PLC0415

    from apps.maps import ordering  # noqa: PLC0415
    from apps.operations import schemas  # noqa: PLC0415

    assert schemas.POSITION_KEY_PATTERN == ordering.KEY_PATTERN
    state: dict[str, Any] = {
        "id": str(uuid.uuid4()),
        "parent_id": None,
        "text": "",
        "style": {},
        "version": 1,
    }
    for key in ("a0", "V0", "0"):
        assert not ordering.is_valid_key(key)
        with pytest.raises(ValidationError):
            schemas.NodeState.model_validate(state | {"position": key})
    for key in ("a1", "V", "z" * 64):
        assert ordering.is_valid_key(key)
        schemas.NodeState.model_validate(state | {"position": key})


@pytest.mark.parametrize(
    ("query", "status"),
    [
        ("?since=1", 422),
        ("?since=0", 200),
        ("?since=9007199254740992", 422),
        ("?before=9007199254740991", 200),
        ("?before=9007199254740992", 422),
    ],
)
def test_log_cursors_use_the_contract_bounds(
    api_client: APIClient, ops_world: OpsWorld, query: str, status: int
) -> None:
    response = api_client.get(
        f"/api/v1/maps/{ops_world.map.pk}/operations/{query}", **auth(ops_world.viewer)
    )

    assert response.status_code == status, response.content


def test_undo_of_a_restore_after_another_actor_redid_a_move(ops_world: OpsWorld) -> None:
    # A redo reinstates an older stamp, so "stamps <= base" cannot see it;
    # the restore's own recorded stamps must still match.
    w = ops_world
    elsewhere = add_node(w.root, "Q2")
    created = create_node(w.map, w.editor, w.root, "N")
    node_id = created["result"]["node"]["id"]
    moved = submit(
        w.map,
        w.other,
        "node.move",
        {"node_id": node_id, "parent_id": str(elsewhere.pk), "after_id": None},
    )
    move_undone = undo(w.map, w.other, moved["seq"])
    create_undone = undo(w.map, w.editor, created["seq"])
    restored = redo(w.map, w.editor, create_undone["seq"])
    redo(w.map, w.other, move_undone["seq"])
    assert str(node(node_id).parent_id) == str(elsewhere.pk)

    _unchanged_conflict(
        w, lambda: undo(w.map, w.editor, restored["seq"]), UndoConflictReason.FIELD_CHANGED
    )
    assert node(node_id).deleted_at is None


# ---------------------------------------------------------------- round 2: absent style keys


def _style(world: OpsWorld, actor: Any, node_id: str, patch: dict[str, Any]) -> dict[str, Any]:  # noqa: ANN401
    return submit(world.map, actor, "node.update_style", {"node_id": node_id, "style_patch": patch})


def _state(world: OpsWorld) -> tuple[Any, ...]:
    return (
        version(world.map),
        Operation.objects.filter(map=world.map).count(),
        sorted(Node.objects.filter(map=world.map).values_list("id", "deleted_at", "text", "style")),
    )


def _rejected(world: OpsWorld, action: Any) -> None:  # noqa: ANN401
    before = _state(world)
    with pytest.raises(UndoConflict) as caught:
        action()
    assert caught.value.sub_reason is UndoConflictReason.FIELD_CHANGED
    assert _state(world) == before


def test_redo_of_a_delete_keeps_a_style_key_added_after_the_restore(ops_world: OpsWorld) -> None:
    w = ops_world
    parent = add_node(w.root, "P")
    deleted = _delete(w, w.editor, parent.pk)
    restored = undo(w.map, w.editor, deleted["seq"])
    _style(w, w.other, str(parent.pk), {"color": "#112233"})

    _rejected(w, lambda: redo(w.map, w.editor, restored["seq"]))
    assert node(parent.pk).style == {"color": "#112233"}


def test_undo_of_a_create_keeps_a_style_key_added_by_another_actor(ops_world: OpsWorld) -> None:
    w = ops_world
    created = create_node(w.map, w.editor, w.root, "N", style={"icon": "star"})
    node_id = created["result"]["node"]["id"]
    _style(w, w.other, node_id, {"color": "#112233"})

    _rejected(w, lambda: undo(w.map, w.editor, created["seq"]))
    assert node(node_id).deleted_at is None


def test_a_style_key_added_and_undone_by_another_actor_is_net_zero(ops_world: OpsWorld) -> None:
    w = ops_world
    created = create_node(w.map, w.editor, w.root, "N")
    node_id = created["result"]["node"]["id"]
    styled = _style(w, w.other, node_id, {"color": "#112233"})
    undo(w.map, w.other, styled["seq"])

    undo(w.map, w.editor, created["seq"])
    assert node(node_id).deleted_at is not None

    parent = add_node(w.root, "P")
    deleted = _delete(w, w.editor, parent.pk)
    restored = undo(w.map, w.editor, deleted["seq"])
    styled = _style(w, w.other, str(parent.pk), {"icon": "flag"})
    undo(w.map, w.other, styled["seq"])

    redo(w.map, w.editor, restored["seq"])
    assert node(parent.pk).deleted_at is not None


# ---------------------------------------------------------------- round 2: identity model


def test_an_accepted_create_replays_after_the_freshness_window(ops_world: OpsWorld) -> None:
    import time_machine  # noqa: PLC0415

    from apps.operations import services  # noqa: PLC0415
    from apps.operations.tests.helpers import submission  # noqa: PLC0415

    payload = {"node_id": new_id(), "parent_id": str(ops_world.root.pk), "after_id": None}
    sub = submission("node.create", payload | {"text": "", "style": {}})
    first = services.apply_operation(
        map_id=ops_world.map.pk, actor=ops_world.editor, submission=sub
    )

    with time_machine.travel(timezone.now() + timedelta(hours=25), tick=False):
        again = services.apply_operation(
            map_id=ops_world.map.pk, actor=ops_world.editor, submission=sub
        )
        never_accepted = submission(
            "node.create", payload | {"node_id": new_id(), "text": "", "style": {}}
        )
        stale = never_accepted.model_copy(
            update={
                "payload": sub.payload.model_copy(
                    update={"node_id": _uuid7_at(timezone.now() - timedelta(hours=25))}
                )
            }
        )
        with pytest.raises(DomainError) as caught:
            services.apply_operation(
                map_id=ops_world.map.pk, actor=ops_world.editor, submission=stale
            )

    assert (again.created, again.operation) == (False, first.operation)
    assert caught.value.reason == Reason.INVALID_PAYLOAD


def test_link_restore_lookup_can_use_the_deletion_marker_index(ops_world: OpsWorld) -> None:
    from django.db import connection  # noqa: PLC0415

    from apps.maps.tests.factories import add_node  # noqa: PLC0415

    # The plan depends on table statistics, so pin them: many deleted links with
    # distinct markers, analyzed in this transaction, make one marker selective
    # whatever other tests or autovacuum left behind (rolled back with the test).
    source = ops_world.root.pk
    target = add_node(ops_world.root, "target").pk
    with connection.cursor() as cursor:
        cursor.execute(
            "INSERT INTO maps_link (id, map_id, source_id, target_id, version, label_seq,"
            " last_seq, deleted_at, deleted_by_seq, created_at, updated_at)"
            " SELECT gen_random_uuid(), %s, %s, %s, 1, 0, 0, now(), n, now(), now()"
            " FROM generate_series(100, 5099) AS n",
            [ops_world.map.pk, source, target],
        )
        cursor.execute("ANALYZE maps_link")

    marked = Link.objects.filter(map_id=ops_world.map.pk, deleted_by_seq=7).order_by("id")
    sql, params = marked.query.sql_with_params()
    with connection.cursor() as cursor:
        cursor.execute("SET LOCAL enable_seqscan = off")
        cursor.execute(f"EXPLAIN {sql}", params)
        plan = "\n".join(row[0] for row in cursor.fetchall())

    assert "maps_link_deleted_by" in plan, plan
