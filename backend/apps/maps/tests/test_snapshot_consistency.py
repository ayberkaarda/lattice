"""The snapshot reads one database state even while an operation commits.

A writer on its own connection follows the locking rule (map row first),
adds a node and bumps ``Map.version`` in one transaction. It is started
after the snapshot has read the version and before it reads the nodes.
"""

from __future__ import annotations

import contextlib
import threading
import uuid
from typing import TYPE_CHECKING, Any

import pytest
from django.db import DatabaseError, connections, transaction
from psycopg import IsolationLevel

from apps.accounts.tests.factories import UserFactory
from apps.maps import selectors, services
from apps.maps.models import Map, Node
from apps.maps.tests.factories import root_of
from apps.workspaces.tests.factories import WorkspaceFactory

if TYPE_CHECKING:
    from collections.abc import Iterator

pytestmark = pytest.mark.django_db(transaction=True)

LATE_NODE = """
INSERT INTO maps_node (id, map_id, parent_id, position, text, style, version, created_seq,
                       text_seq, style_seqs, struct_seq, last_seq, created_at, updated_at)
VALUES (%s, %s, %s, 'W', 'late', '{}', 1, 1, 0, '{}', 1, 1, now(), now())
"""


class _Writer:
    """Commit one operation-like change on a separate connection, in a thread."""

    def __init__(self, map_id: uuid.UUID, root_id: uuid.UUID, *, lock_timeout_ms: int) -> None:
        self.map_id = map_id
        self.root_id = root_id
        self.lock_timeout_ms = lock_timeout_ms
        self.error: BaseException | None = None
        self.ran = False

    def _run(self) -> None:
        session = connections.create_connection("default")
        try:
            with session.cursor() as cursor:
                cursor.execute("BEGIN")
                cursor.execute(f"SET LOCAL lock_timeout = {int(self.lock_timeout_ms)}")
                cursor.execute(
                    "SELECT 1 FROM maps_map WHERE id = %s FOR NO KEY UPDATE", [self.map_id]
                )
                cursor.execute(LATE_NODE, [uuid.uuid7(), self.map_id, self.root_id])
                cursor.execute(
                    "UPDATE maps_map SET version = version + 1 WHERE id = %s", [self.map_id]
                )
                cursor.execute("COMMIT")
        except DatabaseError as error:
            self.error = error
        finally:
            session.close()

    def run_once(self) -> None:
        if self.ran:
            return
        self.ran = True
        thread = threading.Thread(target=self._run)
        thread.start()
        thread.join(timeout=30)
        assert not thread.is_alive()


class _NodesAfterWriter:
    """Stand-in for ``selectors.Node`` that lets the writer commit first."""

    def __init__(self, writer: _Writer) -> None:
        self.writer = writer

    @property
    def objects(self) -> Any:  # noqa: ANN401
        self.writer.run_once()
        return Node.objects


def _map() -> tuple[Map, Node]:
    owner = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)
    created = services.create_map(workspace_id=workspace.pk, actor=owner, title="Busy")
    return created, root_of(created)


def test_snapshot_ignores_a_writer_committing_midway(monkeypatch: pytest.MonkeyPatch) -> None:
    busy, root = _map()
    writer = _Writer(busy.pk, root.pk, lock_timeout_ms=5_000)
    monkeypatch.setattr(selectors, "Node", _NodesAfterWriter(writer))

    snap = selectors.snapshot(busy.pk)

    assert writer.ran
    assert writer.error is None
    assert snap.version == 0
    assert [node["text"] for node in snap.nodes] == ["Busy"]
    monkeypatch.undo()
    fresh = selectors.snapshot(busy.pk)
    assert fresh.version == 1
    assert sorted(node["text"] for node in fresh.nodes) == ["Busy", "late"]


def test_without_one_snapshot_the_reads_would_disagree(monkeypatch: pytest.MonkeyPatch) -> None:
    """Control: the same interleaving breaks plain autocommit reads."""
    busy, root = _map()
    writer = _Writer(busy.pk, root.pk, lock_timeout_ms=5_000)
    monkeypatch.setattr(selectors, "Node", _NodesAfterWriter(writer))

    @contextlib.contextmanager
    def no_snapshot(_: uuid.UUID) -> Iterator[None]:
        yield

    monkeypatch.setattr(selectors, "consistent_read", no_snapshot)

    snap = selectors.snapshot(busy.pk)

    assert snap.version == 0
    assert len(snap.nodes) == 2


def test_inside_a_read_committed_transaction_the_map_is_locked(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    busy, root = _map()
    writer = _Writer(busy.pk, root.pk, lock_timeout_ms=200)
    monkeypatch.setattr(selectors, "Node", _NodesAfterWriter(writer))

    with transaction.atomic():
        snap = selectors.snapshot(busy.pk)
        version_now = Map.objects.get(pk=busy.pk).version

    assert writer.error is not None
    assert getattr(writer.error.__cause__, "sqlstate", None) == "55P03"  # lock_not_available
    assert snap.version == version_now == 0
    assert len(snap.nodes) == 1


def test_inside_a_repeatable_read_transaction_its_snapshot_is_used(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    busy, root = _map()
    writer = _Writer(busy.pk, root.pk, lock_timeout_ms=5_000)
    monkeypatch.setattr(selectors, "Node", _NodesAfterWriter(writer))
    connection = connections["default"]
    connection.ensure_connection()
    raw = connection.connection
    raw.isolation_level = IsolationLevel.REPEATABLE_READ

    try:
        with transaction.atomic():
            Map.objects.get(pk=busy.pk)  # takes the transaction snapshot
            snap = selectors.snapshot(busy.pk)
    finally:
        raw.isolation_level = None

    assert writer.error is None
    assert snap.version == 0
    assert len(snap.nodes) == 1


def test_isolation_settings_are_restored_after_a_snapshot() -> None:
    busy, _ = _map()
    connection = connections["default"]
    connection.ensure_connection()
    before = (connection.connection.isolation_level, connection.connection.read_only)

    selectors.snapshot(busy.pk)

    assert (connection.connection.isolation_level, connection.connection.read_only) == before
    with transaction.atomic():
        Map.objects.filter(pk=busy.pk).update(title="Writable again")
    assert Map.objects.get(pk=busy.pk).title == "Writable again"
