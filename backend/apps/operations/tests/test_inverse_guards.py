"""Guards of stored inverses: stale markers, link restore preconditions, error mapping."""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING

import pytest
from django.db import transaction
from django.utils import timezone

from apps.maps.models import Link, Map, Node
from apps.maps.services import lock_map
from apps.operations import applier, services
from apps.operations.errors import RootImmutable, UndoConflict
from apps.operations.schemas import LinkRestorePayload, UndoConflictReason
from apps.operations.tests.helpers import create_node, new_id, operation, redo, submit, undo
from apps.workspaces.permissions import Action
from common.exceptions import DomainNotFound, Reason

if TYPE_CHECKING:
    from pytest_django.fixtures import Settings

    from apps.operations.tests.conftest import OpsWorld


def _revert(world: OpsWorld, seq: int) -> None:
    """Apply the stored inverse of ``seq`` directly (the path undo and redo use)."""
    target = operation(world.map, seq)
    with transaction.atomic():
        locked = lock_map(map_id=world.map.pk, actor=world.editor, action=Action.SUBMIT_OPS)
        origin = services.Origin(actor=world.editor, restore=target.preimage["stamps"]["before"])
        services.apply_inverse(locked.map, target, origin)


def _sub_reason(world: OpsWorld, seq: int) -> UndoConflictReason:
    with pytest.raises(UndoConflict) as caught:
        _revert(world, seq)
    return caught.value.sub_reason


def _link(world: OpsWorld) -> tuple[str, str, str]:
    source = create_node(world.map, world.editor, world.root, "s")["result"]["node"]["id"]
    target = create_node(world.map, world.editor, world.root, "t")["result"]["node"]["id"]
    link = new_id()
    submit(
        world.map,
        world.editor,
        "link.create",
        {"link_id": link, "source_id": source, "target_id": target, "label": None},
    )
    submit(world.map, world.editor, "link.delete", {"link_id": link})
    return source, target, link


def test_a_restore_with_a_stale_marker_is_field_changed(ops_world: OpsWorld) -> None:
    node_id = create_node(ops_world.map, ops_world.editor, ops_world.root)["result"]["node"]["id"]
    submit(ops_world.map, ops_world.editor, "node.delete", {"node_id": node_id, "base_seq": 1})
    undo(ops_world.map, ops_world.editor, 2)
    redo(ops_world.map, ops_world.editor, 3)

    # The redo deleted the node again with marker 4: the delete's own inverse no longer matches.
    assert _sub_reason(ops_world, 2) is UndoConflictReason.FIELD_CHANGED


def test_link_restore_with_a_stale_marker(ops_world: OpsWorld) -> None:
    _link(ops_world)
    undo(ops_world.map, ops_world.editor, 4)
    redo(ops_world.map, ops_world.editor, 5)

    assert _sub_reason(ops_world, 4) is UndoConflictReason.FIELD_CHANGED


def test_link_restore_needs_live_endpoints(ops_world: OpsWorld) -> None:
    source, _, _ = _link(ops_world)
    submit(ops_world.map, ops_world.other, "node.delete", {"node_id": source, "base_seq": 4})

    assert _sub_reason(ops_world, 4) is UndoConflictReason.PARENT_DELETED


def test_link_restore_needs_a_free_pair(ops_world: OpsWorld) -> None:
    source, target, _ = _link(ops_world)
    submit(
        ops_world.map,
        ops_world.other,
        "link.create",
        {"link_id": new_id(), "source_id": source, "target_id": target, "label": "new"},
    )

    assert _sub_reason(ops_world, 4) is UndoConflictReason.FIELD_CHANGED


def test_link_restore_respects_the_link_limit(ops_world: OpsWorld, settings: Settings) -> None:
    source, target, _ = _link(ops_world)
    submit(
        ops_world.map,
        ops_world.other,
        "link.create",
        {"link_id": new_id(), "source_id": target, "target_id": source, "label": None},
    )
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_LINKS_PER_MAP": 1}

    with pytest.raises(UndoConflict) as caught:
        _revert(ops_world, 4)
    assert caught.value.sub_reason is UndoConflictReason.LIMIT_EXCEEDED
    assert caught.value.extra == {"limit": "MAX_LINKS_PER_MAP", "maximum": 1}


def test_restoring_an_unknown_link_is_not_found(ops_world: OpsWorld) -> None:
    locked = Map.objects.get(pk=ops_world.map.pk)
    ctx = applier.Context(map=locked, seq=1, now=timezone.now(), restore={})
    payload = LinkRestorePayload(link_id=uuid.uuid4(), deleted_by_seq=1)

    with pytest.raises(DomainNotFound):
        applier.apply("link.restore", payload, ctx)
    assert not Link.objects.exists()


def test_errors_without_a_sub_reason_propagate(
    ops_world: OpsWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    create_node(ops_world.map, ops_world.editor, ops_world.root)

    def refuse(*_: object) -> applier.Applied:
        raise RootImmutable

    monkeypatch.setitem(applier.HANDLERS, "node.delete", refuse)
    with pytest.raises(RootImmutable) as caught:
        undo(ops_world.map, ops_world.editor, 1)
    assert caught.value.reason == Reason.ROOT_IMMUTABLE


def test_operations_name_their_map_and_seq_only(ops_world: OpsWorld) -> None:
    create_node(ops_world.map, ops_world.editor, ops_world.root, "private text")

    assert str(operation(ops_world.map, 1)) == f"operation:{ops_world.map.pk}:1"


def test_other_integrity_errors_of_an_insert_propagate(ops_world: OpsWorld) -> None:
    from django.db import IntegrityError  # noqa: PLC0415

    with pytest.raises(IntegrityError, match="maps_node_position_canonical"):
        applier._insert(  # noqa: SLF001 - the insert guard itself
            Node,
            id=uuid.uuid7(),
            map_id=ops_world.map.pk,
            parent_id=ops_world.root.pk,
            position="0",
        )
