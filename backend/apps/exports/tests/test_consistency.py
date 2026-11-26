"""An export reads one database state even while an operation commits.

A writer on its own connection follows the locking rule (map row first),
renames the map, adds a node and bumps ``Map.version`` in one transaction.
It commits after the export has read the title and before it reads the
version and the nodes; the export must still describe the old state.
"""

from __future__ import annotations

import contextlib
import json
import threading
import uuid
from typing import TYPE_CHECKING

import pytest
from django.db import DatabaseError, connections

from apps.accounts.tests.factories import UserFactory
from apps.exports.tests.helpers import read
from apps.maps import selectors as map_selectors
from apps.maps import services
from apps.maps.tests.factories import root_of
from apps.workspaces.tests.factories import WorkspaceFactory
from apps.workspaces.tests.helpers import auth

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

    from rest_framework.test import APIClient

pytestmark = pytest.mark.django_db(transaction=True)

LATE_NODE = """
INSERT INTO maps_node (id, map_id, parent_id, position, text, style, version, created_seq,
                       text_seq, style_seqs, struct_seq, last_seq, created_at, updated_at)
VALUES (%s, %s, %s, 'W', 'late', '{}', 1, 1, 0, '{}', 1, 1, now(), now())
"""


class _Writer:
    def __init__(self, map_id: uuid.UUID, root_id: uuid.UUID) -> None:
        self.map_id = map_id
        self.root_id = root_id
        self.error: BaseException | None = None
        self.ran = False

    def _run(self) -> None:
        session = connections.create_connection("default")
        try:
            with session.cursor() as cursor:
                cursor.execute("BEGIN")
                cursor.execute("SET LOCAL lock_timeout = 5000")
                cursor.execute(
                    "SELECT 1 FROM maps_map WHERE id = %s FOR NO KEY UPDATE", [self.map_id]
                )
                cursor.execute(LATE_NODE, [uuid.uuid7(), self.map_id, self.root_id])
                cursor.execute(
                    "UPDATE maps_map SET version = version + 1, title = 'Renamed' WHERE id = %s",
                    [self.map_id],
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


def _snapshot_after(writer: _Writer) -> Callable[[uuid.UUID], map_selectors.Snapshot]:
    """Wrap the snapshot selector so the writer commits right before it runs."""
    original = map_selectors.snapshot

    def snapshot(map_id: uuid.UUID) -> map_selectors.Snapshot:
        writer.run_once()
        return original(map_id)

    return snapshot


@pytest.mark.parametrize("kind", ["markdown", "json"])
def test_export_ignores_a_writer_committing_midway(
    api_client: APIClient, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    owner = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)
    busy = services.create_map(workspace_id=workspace.pk, actor=owner, title="Busy")
    writer = _Writer(busy.pk, root_of(busy).pk)
    monkeypatch.setattr(map_selectors, "snapshot", _snapshot_after(writer))

    response = api_client.get(f"/api/v1/maps/{busy.pk}/export/?kind={kind}", **auth(owner))

    assert response.status_code == 200, response.content
    assert writer.ran
    assert writer.error is None
    if kind == "markdown":
        assert read(response).decode() == "# Busy\n\n- Busy\n"
    else:
        document = json.loads(read(response))
        assert (document["title"], document["version"]) == ("Busy", 0)
        assert [node["text"] for node in document["nodes"]] == ["Busy"]
    monkeypatch.undo()
    fresh = json.loads(
        read(api_client.get(f"/api/v1/maps/{busy.pk}/export/?kind=json", **auth(owner)))
    )
    assert (fresh["title"], fresh["version"]) == ("Renamed", 1)
    assert sorted(node["text"] for node in fresh["nodes"]) == ["Busy", "late"]


def test_without_one_snapshot_the_export_would_mix_states(
    api_client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Control: the same interleaving breaks plain autocommit reads."""
    owner = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)
    busy = services.create_map(workspace_id=workspace.pk, actor=owner, title="Busy")
    writer = _Writer(busy.pk, root_of(busy).pk)
    monkeypatch.setattr(map_selectors, "snapshot", _snapshot_after(writer))

    @contextlib.contextmanager
    def no_snapshot(*args: object, **kwargs: object) -> Iterator[bool]:
        del args, kwargs
        yield False

    monkeypatch.setattr(map_selectors, "_read_transaction", no_snapshot)

    document = json.loads(
        read(api_client.get(f"/api/v1/maps/{busy.pk}/export/?kind=json", **auth(owner)))
    )

    assert (document["title"], document["version"]) == ("Busy", 1)
    assert len(document["nodes"]) == 2
