"""Concurrent duplicates at the maps-per-workspace limit: exactly one wins.

Both requests run on their own connections. Each has read its source
snapshot before either starts writing (a barrier inside the snapshot read),
so both race for the destination workspace with the same count in view; the
workspace lock must serialise them and the loser must see the winner's map.
"""

from __future__ import annotations

import threading
from typing import TYPE_CHECKING

import pytest
from django.db import connections

from apps.accounts.tests.factories import UserFactory
from apps.maps import limits, selectors, services
from apps.maps.models import Map
from apps.maps.tests.factories import add_node, make_map, root_of
from apps.workspaces.models import Role
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory

if TYPE_CHECKING:
    import uuid

    from pytest_django.fixtures import Settings

pytestmark = pytest.mark.django_db(transaction=True)

CONTENDERS = 2


@pytest.mark.parametrize("attempt", range(3))
def test_only_one_duplicate_fits_under_the_map_limit(
    settings: Settings, monkeypatch: pytest.MonkeyPatch, attempt: int
) -> None:
    owner = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)
    editor = MembershipFactory.create(workspace=workspace, role=Role.EDITOR).user
    source = make_map(workspace, created_by=owner, title=f"Source {attempt}")
    add_node(root_of(source), "child")
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_MAPS_PER_WORKSPACE": 2}

    barrier = threading.Barrier(CONTENDERS, timeout=30)
    original = selectors.snapshot

    def snapshot_then_wait(map_id: uuid.UUID) -> selectors.Snapshot:
        result = original(map_id)
        barrier.wait()
        return result

    monkeypatch.setattr(selectors, "snapshot", snapshot_then_wait)
    outcomes: list[object] = []
    lock = threading.Lock()

    def contend(actor: object) -> None:
        try:
            created = services.duplicate_map(map_id=source.pk, actor=actor)  # type: ignore[arg-type]
            outcome: object = created.pk
        except limits.LimitExceeded as error:
            outcome = error
        finally:
            connections.close_all()
        with lock:
            outcomes.append(outcome)

    threads = [threading.Thread(target=contend, args=(actor,)) for actor in (owner, editor)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60)
        assert not thread.is_alive()

    errors = [outcome for outcome in outcomes if isinstance(outcome, limits.LimitExceeded)]
    assert len(outcomes) == CONTENDERS
    assert len(errors) == 1
    assert errors[0].extra == {"limit": "MAX_MAPS_PER_WORKSPACE", "maximum": 2}
    assert Map.objects.filter(workspace=workspace).count() == 2
