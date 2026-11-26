"""Database guarantees of the operation log (migrations 0001 and 0002)."""

from __future__ import annotations

import hashlib
import uuid
from typing import TYPE_CHECKING, Any

import pytest
from django.db import IntegrityError, connection, transaction

from apps.maps.tests.factories import make_map
from apps.operations.models import Operation
from apps.operations.tests.helpers import create_node, undo, version
from apps.workspaces.models import Workspace

if TYPE_CHECKING:
    from apps.operations.tests.conftest import OpsWorld

HASH = hashlib.sha256(b"x").digest()


def _row(world: OpsWorld, seq: int = 1, **fields: Any) -> Operation:  # noqa: ANN401
    values: dict[str, Any] = {
        "map": world.map,
        "seq": seq,
        "actor": world.editor,
        "kind": "map.update_settings",
        "payload": {"settings_patch": {"theme": "moss"}},
        "inverse": {"kind": "map.update_settings", "payload": {"settings_patch": {"theme": None}}},
        "result": {"settings": {"theme": "moss"}},
        "preimage": {"values": {}, "stamps": {"before": {}, "after": {}}},
    }
    return Operation(**(values | fields))


def _immediately(action: Any) -> None:  # noqa: ANN401
    """Run ``action`` and check deferred constraints at once, inside a savepoint."""
    with transaction.atomic():
        action()
        with connection.cursor() as cursor:
            cursor.execute("SET CONSTRAINTS ALL IMMEDIATE")


@pytest.mark.parametrize(
    ("name", "fields"),
    [
        ("operations_seq_positive", {"seq": 0}),
        ("operations_kind_known", {"kind": "node.explode"}),
        ("operations_submission_identity", {"client_id": uuid.uuid4()}),
        ("operations_submission_identity", {"client_id": uuid.uuid4(), "client_seq": 1}),
        (
            "operations_submission_identity",
            {"client_id": uuid.uuid4(), "client_seq": 1, "payload_hash": b"short"},
        ),
        ("operations_submission_identity", {"client_seq": 1, "payload_hash": HASH}),
        ("operations_undo_or_redo", {"seq": 3, "undo_of_seq": 1, "redo_of_seq": 2}),
        ("operations_refers_to_earlier", {"undo_of_seq": 1}),
        ("operations_inverse_object", {"inverse": ["not", "an", "object"]}),
    ],
)
def test_check_constraints(ops_world: OpsWorld, name: str, fields: dict[str, Any]) -> None:
    with pytest.raises(IntegrityError, match=name):
        _immediately(lambda: _row(ops_world, **fields).save())


def test_seq_and_submission_identity_are_unique(ops_world: OpsWorld) -> None:
    _row(ops_world, 1, client_id=uuid.uuid4(), client_seq=1, payload_hash=HASH).save()
    first = Operation.objects.get(map=ops_world.map, seq=1)

    with pytest.raises(IntegrityError, match="operations_map_seq_unique"):
        _immediately(lambda: _row(ops_world, 1).save())
    with pytest.raises(IntegrityError, match="operations_submission_unique"):
        _immediately(
            lambda: _row(
                ops_world, 2, client_id=first.client_id, client_seq=1, payload_hash=HASH
            ).save()
        )
    # Server operations have no identity and never collide.
    _row(ops_world, 2).save()
    _row(ops_world, 3).save()


def test_one_undo_per_target_and_one_redo_per_undo(ops_world: OpsWorld) -> None:
    for seq in (1, 2):
        _row(ops_world, seq).save()
    _row(ops_world, 3, undo_of_seq=1).save()
    _row(ops_world, 4, redo_of_seq=3).save()

    with pytest.raises(IntegrityError, match="operations_one_undo_per_target"):
        _immediately(lambda: _row(ops_world, 5, undo_of_seq=1).save())
    with pytest.raises(IntegrityError, match="operations_one_redo_per_undo"):
        _immediately(lambda: _row(ops_world, 5, redo_of_seq=3).save())


@pytest.mark.parametrize("column", ["undo_of_seq", "redo_of_seq"])
def test_undo_and_redo_refer_to_an_operation_of_the_same_map(
    ops_world: OpsWorld, column: str
) -> None:
    other = make_map(ops_world.map.workspace, created_by=ops_world.owner, title="Other")
    foreign = _row(ops_world, 4)
    foreign.map = other
    foreign.save()

    # seq 4 exists only in the other map's log.
    with pytest.raises(
        IntegrityError, match=f"operations_{column.split('_', maxsplit=1)[0]}_of_same_map"
    ):
        _immediately(lambda: _row(ops_world, 5, **{column: 4}).save())


def test_operations_are_append_only(ops_world: OpsWorld) -> None:
    create_node(ops_world.map, ops_world.editor, ops_world.root, "a")

    with pytest.raises(IntegrityError, match="operations_append_only"):
        _immediately(lambda: Operation.objects.filter(map=ops_world.map).update(kind="node.move"))
    with pytest.raises(IntegrityError, match="operations_deleted_with_map"):
        _immediately(lambda: Operation.objects.filter(map=ops_world.map).delete())
    assert Operation.objects.filter(map=ops_world.map).count() == 1


def test_the_log_goes_with_its_workspace(ops_world: OpsWorld) -> None:
    created = create_node(ops_world.map, ops_world.editor, ops_world.root, "a")
    undo(ops_world.map, ops_world.editor, created["seq"])
    assert version(ops_world.map) == 2

    _immediately(lambda: Workspace.objects.filter(pk=ops_world.map.workspace_id).delete())

    assert not Operation.objects.exists()
