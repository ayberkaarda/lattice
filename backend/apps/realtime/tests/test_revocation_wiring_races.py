"""Revocations and operations serialize on the same rows (specification 4.6).

Real concurrent transactions on separate connections: a committed removal,
role change, deactivation, workspace deletion or archive is never followed by
an accepted operation of the affected user, and a revocation that starts while
an operation is in flight waits for that operation to commit.
"""

from __future__ import annotations

import threading
from typing import TYPE_CHECKING

import pytest
from django.db import transaction

from apps.accounts import services as accounts
from apps.accounts.models import User
from apps.maps import services as maps
from apps.maps.errors import MapArchived
from apps.maps.models import Map
from apps.maps.tests.concurrency import Worker, wait_for, wait_until_blocked
from apps.operations.models import Operation
from apps.operations.tests.helpers import create_node
from apps.workspaces import services as workspaces
from apps.workspaces.models import Membership, Role, Workspace
from common.exceptions import DomainNotFound, DomainPermissionDenied

if TYPE_CHECKING:
    from collections.abc import Callable

    from pytest_django.fixtures import Settings

    from apps.realtime.tests.conftest import RealtimeWorld

HOLD_SECONDS = 10


@pytest.fixture(autouse=True)
def _patient_locks(settings: Settings) -> None:
    """Long enough lock waits that the blocked side waits instead of timing out."""
    settings.LATTICE_OPERATION_LOCK_TIMEOUT_MS = 15_000
    settings.LATTICE_OPERATION_STATEMENT_TIMEOUT_MS = 20_000


def _changes(world: RealtimeWorld) -> dict[str, Callable[[], object]]:
    """Every revocation of the editor's write access, through its service."""
    editor = world.editor
    return {
        "removal": lambda: workspaces.remove_member(
            workspace_id=world.workspace.pk, actor=world.owner, user_id=editor.pk
        ),
        "leave": lambda: workspaces.remove_member(
            workspace_id=world.workspace.pk, actor=editor, user_id=editor.pk
        ),
        "role change": lambda: workspaces.change_member_role(
            workspace_id=world.workspace.pk, actor=world.owner, user_id=editor.pk, role=Role.VIEWER
        ),
        "deactivation": lambda: accounts.deactivate_user(editor.pk),
        "workspace deletion": lambda: workspaces.delete_workspace(
            workspace_id=world.workspace.pk, actor=world.owner
        ),
        "archive": lambda: maps.archive_map(map_id=world.map.pk, actor=world.owner),
    }


REFUSAL: dict[str, type[Exception]] = {
    "removal": DomainNotFound,
    "leave": DomainNotFound,
    "role change": DomainPermissionDenied,
    "deactivation": DomainNotFound,
    "workspace deletion": DomainNotFound,
    "archive": MapArchived,
}


def _applied(world: RealtimeWorld, change: str) -> bool:
    """Whether ``change`` is committed."""
    editor = Membership.objects.filter(workspace_id=world.workspace.pk, user=world.editor)
    checks: dict[str, Callable[[], bool]] = {
        "removal": lambda: not editor.exists(),
        "leave": lambda: not editor.exists(),
        "role change": lambda: editor.get().role == Role.VIEWER,
        "deactivation": lambda: not User.objects.get(pk=world.editor.pk).is_active,
        "workspace deletion": lambda: not Workspace.objects.filter(pk=world.workspace.pk).exists(),
        "archive": lambda: Map.objects.get(pk=world.map.pk).archived_at is not None,
    }
    return checks[change]()


def _held(target: Callable[[], object]) -> tuple[Worker, threading.Event]:
    """Run ``target`` in a transaction on its own connection and keep it open."""
    held, release = threading.Event(), threading.Event()

    def run() -> None:
        with transaction.atomic():
            target()
            held.set()
            release.wait(HOLD_SECONDS)

    worker = Worker(run).start()
    wait_for(held)
    return worker, release


@pytest.mark.parametrize("change", list(REFUSAL))
def test_an_operation_waiting_for_a_revocation_is_refused_once_it_commits(
    world: RealtimeWorld, change: str
) -> None:
    holder, release = _held(_changes(world)[change])

    submitter = Worker(lambda: create_node(world.map, world.editor, world.root, "late")).start()
    # The operation must wait for the revocation, not read around it.
    wait_until_blocked(submitter.pid or 0)
    release.set()
    holder.join()
    submitter.join()

    assert holder.error is None
    assert isinstance(submitter.error, REFUSAL[change]), submitter.error
    assert not Operation.objects.filter(actor=world.editor).exists()
    assert _applied(world, change)


@pytest.mark.parametrize("change", list(REFUSAL))
def test_a_revocation_waits_for_an_operation_in_flight(world: RealtimeWorld, change: str) -> None:
    holder, release = _held(lambda: create_node(world.map, world.editor, world.root, "early"))

    revoker = Worker(_changes(world)[change]).start()
    wait_until_blocked(revoker.pid or 0)
    assert not _applied(world, change)
    release.set()
    holder.join()
    revoker.join()

    assert (holder.error, revoker.error) == (None, None)
    assert _applied(world, change)
    if change != "workspace deletion":  # deletion takes the map and its log with it
        assert Operation.objects.filter(actor=world.editor).count() == 1
