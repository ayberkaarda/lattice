"""The broadcast extension point: committed operations reach the configured sink."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any, ClassVar

import pytest

from apps.operations import broadcast, services
from apps.operations.errors import UndoConflict
from apps.operations.tests.helpers import create_node, new_id, submission, submit, undo

if TYPE_CHECKING:
    import uuid
    from collections.abc import Mapping

    from pytest_django import DjangoCaptureOnCommitCallbacks
    from pytest_django.fixtures import Settings

    from apps.operations.tests.conftest import OpsWorld

SINK = "apps.operations.tests.test_broadcast.RecordingSink"


class RecordingSink:
    """Keeps every published operation (class-level, the sink is built per call)."""

    published: ClassVar[list[tuple[uuid.UUID, dict[str, Any]]]] = []

    def publish(self, *, map_id: uuid.UUID, operation: Mapping[str, Any]) -> None:
        self.published.append((map_id, dict(operation)))


class FailingSink:
    """A sink whose transport is down."""

    def publish(self, *, map_id: uuid.UUID, operation: Mapping[str, Any]) -> None:
        del map_id, operation
        msg = "transport down"
        raise RuntimeError(msg)


class NotASink:
    """Has no publish method."""


@pytest.fixture
def recording(settings: Settings) -> list[tuple[uuid.UUID, dict[str, Any]]]:
    settings.LATTICE_OPERATION_SINK = SINK
    RecordingSink.published = []
    return RecordingSink.published


def test_the_default_sink_discards(ops_world: OpsWorld) -> None:
    sink = broadcast.get_sink()

    assert isinstance(sink, broadcast.DiscardingSink)
    assert isinstance(sink, broadcast.OperationSink)
    sink.publish(map_id=ops_world.map.pk, operation={"seq": 1})


def test_committed_operations_are_published_after_commit(
    ops_world: OpsWorld,
    recording: list[tuple[uuid.UUID, dict[str, Any]]],
    django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
) -> None:
    with django_capture_on_commit_callbacks(execute=True) as callbacks:
        created = create_node(ops_world.map, ops_world.editor, ops_world.root, "a")
        assert recording == []
        undone = undo(ops_world.map, ops_world.editor, created["seq"])

    assert len(callbacks) == 2
    assert recording == [(ops_world.map.pk, created), (ops_world.map.pk, undone)]


def test_rejections_and_replays_are_not_published(
    ops_world: OpsWorld,
    recording: list[tuple[uuid.UUID, dict[str, Any]]],
    django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
) -> None:
    payload = {"node_id": new_id(), "parent_id": str(ops_world.root.pk), "after_id": None}
    sub = submission("node.create", payload | {"text": "", "style": {}})
    with django_capture_on_commit_callbacks(execute=True):
        services.apply_operation(map_id=ops_world.map.pk, actor=ops_world.editor, submission=sub)
        replay = services.apply_operation(
            map_id=ops_world.map.pk, actor=ops_world.editor, submission=sub
        )
        with pytest.raises(UndoConflict):
            undo(ops_world.map, ops_world.editor, 99)

    assert replay.created is False
    assert len(recording) == 1


def test_a_failing_sink_is_logged_and_does_not_undo_the_commit(
    ops_world: OpsWorld,
    settings: Settings,
    django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
    caplog: pytest.LogCaptureFixture,
) -> None:
    settings.LATTICE_OPERATION_SINK = "apps.operations.tests.test_broadcast.FailingSink"

    with caplog.at_level(logging.ERROR), django_capture_on_commit_callbacks(execute=True):
        created = submit(
            ops_world.map,
            ops_world.editor,
            "map.update_settings",
            {"settings_patch": {"layout": "radial"}},
        )

    assert created["seq"] == 1
    assert any("transport down" in str(record.exc_info) for record in caplog.records)


def test_a_misconfigured_sink_is_rejected(settings: Settings) -> None:
    settings.LATTICE_OPERATION_SINK = "apps.operations.tests.test_broadcast.NotASink"

    with pytest.raises(TypeError, match="does not implement OperationSink"):
        broadcast.get_sink()
