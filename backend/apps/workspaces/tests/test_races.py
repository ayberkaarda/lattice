"""Account deactivation racing owner changes and map creation on real connections.

Deactivation locks every workspace the user owns before the user row, the
same order map creation (workspace, then the actor's user ``KEY SHARE``) and
member changes (workspace first) use, so these races serialise instead of
deadlocking or leaving a workspace without an active owner.
"""

from __future__ import annotations

import threading
import time
from typing import TYPE_CHECKING, Any

import pytest
from django.db import connection

from apps.accounts import locks
from apps.accounts import services as accounts
from apps.accounts.models import User
from apps.accounts.tests.factories import UserFactory
from apps.maps import locking
from apps.maps import services as maps
from apps.maps.models import Map
from apps.realtime import revocation
from apps.workspaces import services
from apps.workspaces.models import Membership, Role
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory
from common.exceptions import DomainConflict, Reason

if TYPE_CHECKING:
    from collections.abc import Callable

    from pytest_django.fixtures import Settings

    from apps.workspaces.models import Workspace

pytestmark = pytest.mark.django_db(transaction=True)

# Long enough for a blocked lock wait to be observable, short enough for CI.
SETTLE_SECONDS = 0.5


@pytest.fixture(autouse=True)
def _patient_locks(settings: Settings) -> None:
    """These races hold locks on purpose and assert that the other side waits, not gives up."""
    settings.LATTICE_DB_LOCK_TIMEOUT_MS = 15_000
    settings.LATTICE_DB_STATEMENT_TIMEOUT_MS = 20_000


class Worker(threading.Thread):
    """Run ``target`` on its own database connection and keep its outcome."""

    def __init__(self, target: Callable[[], Any]) -> None:
        super().__init__(daemon=True)
        self._target_fn = target
        self.result: Any = None
        self.error: BaseException | None = None

    def run(self) -> None:
        try:
            self.result = self._target_fn()
        except BaseException as error:  # noqa: BLE001 - reported to the test thread
            self.error = error
        finally:
            connection.close()

    def finish(self, timeout: float = 30) -> Worker:
        self.join(timeout)
        assert not self.is_alive(), "worker did not finish (lock wait or deadlock)"
        return self


def _outcome(worker: Worker) -> str:
    """``ok`` for a success, the reason for a refused change; anything else fails the test."""
    if worker.error is None:
        return "ok"
    if isinstance(worker.error, DomainConflict):
        return worker.error.reason
    raise worker.error


def _active(user: User) -> bool:
    return User.objects.values_list("is_active", flat=True).get(pk=user.pk)


def _active_owners(workspace: Workspace) -> int:
    return Membership.objects.filter(
        workspace=workspace, role=Role.OWNER, user__is_active=True
    ).count()


def _slow_user_lock(monkeypatch: pytest.MonkeyPatch) -> None:
    """Hold the deactivation's locks a little longer to widen the race window."""
    real = locks.lock_user

    def slow(user_id: Any) -> Any:  # noqa: ANN401
        locked = real(user_id)
        time.sleep(0.2)
        return locked

    monkeypatch.setattr("apps.accounts.services.lock_user", slow)


@pytest.fixture
def team() -> tuple[Workspace, User, User]:
    """Two owners and an editor, so the workspace must keep an active owner."""
    first = UserFactory.create()
    second = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=first)
    MembershipFactory.create(workspace=workspace, user=second, role=Role.OWNER)
    MembershipFactory.create(workspace=workspace, role=Role.EDITOR)
    return workspace, first, second


def test_concurrent_deactivation_of_two_co_owners_keeps_one_active_owner(
    team: tuple[Workspace, User, User], monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace, first, second = team
    _slow_user_lock(monkeypatch)
    barrier = threading.Barrier(2)

    def deactivate(user: User) -> Callable[[], bool]:
        def run() -> bool:
            barrier.wait(timeout=10)
            return accounts.deactivate_user(user.pk)

        return run

    workers = [Worker(deactivate(first)), Worker(deactivate(second))]
    for worker in workers:
        worker.start()
    outcomes = sorted(_outcome(worker.finish()) for worker in workers)

    assert outcomes == [Reason.LAST_OWNER, "ok"]
    assert _active(first) != _active(second)
    assert _active_owners(workspace) == 1


def test_owner_leaving_while_the_co_owner_is_deactivated_keeps_one_active_owner(
    team: tuple[Workspace, User, User], monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace, first, second = team
    _slow_user_lock(monkeypatch)
    barrier = threading.Barrier(2)

    def leave() -> None:
        barrier.wait(timeout=10)
        services.remove_member(workspace_id=workspace.pk, actor=first, user_id=first.pk)

    def deactivate() -> bool:
        barrier.wait(timeout=10)
        return accounts.deactivate_user(second.pk)

    workers = [Worker(leave), Worker(deactivate)]
    for worker in workers:
        worker.start()
    outcomes = sorted(_outcome(worker.finish()) for worker in workers)

    assert outcomes == [Reason.LAST_OWNER, "ok"]
    assert _active_owners(workspace) == 1


def test_deactivation_waits_for_map_creation_holding_the_workspace(
    team: tuple[Workspace, User, User], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Map creation holds the workspace and then key-shares the actor's user row.

    Deactivation of that actor must queue behind the workspace lock instead of
    taking the user row first, which would deadlock with the creation.
    """
    workspace, first, _ = team
    holding = threading.Event()
    resume = threading.Event()
    real_lock_membership = locking.lock_membership

    def paused_lock_membership(workspace_id: Any, user: User) -> Any:  # noqa: ANN401
        holding.set()
        assert resume.wait(timeout=10)
        return real_lock_membership(workspace_id, user)

    monkeypatch.setattr(locking, "lock_membership", paused_lock_membership)
    creation = Worker(lambda: maps.create_map(workspace_id=workspace.pk, actor=first, title="Plan"))
    creation.start()
    assert holding.wait(timeout=10)
    deactivation = Worker(lambda: accounts.deactivate_user(first.pk))
    deactivation.start()
    time.sleep(SETTLE_SECONDS)

    assert deactivation.is_alive(), "deactivation must wait for the workspace lock"
    resume.set()

    assert _outcome(creation.finish()) == "ok"
    assert _outcome(deactivation.finish()) == "ok"
    assert Map.objects.filter(workspace=workspace, created_by=first).count() == 1
    assert not _active(first)


def test_promotion_racing_two_deactivations_keeps_one_active_owner(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An editor's deactivation, their promotion and the promoter's deactivation interleave.

    Without a workspace lock for the editor, the editor's check sees the
    promoter active and the promoter's check sees the promoted editor active,
    so both commit and the remaining member has no active owner.
    """
    promoter = UserFactory.create()
    editor = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=promoter)
    MembershipFactory.create(workspace=workspace, user=editor, role=Role.EDITOR)
    MembershipFactory.create(workspace=workspace, role=Role.EDITOR)
    started, go, checked, finish = (threading.Event() for _ in range(4))
    real_lock_user = locks.lock_user
    real_notify = revocation.notify_user

    def paused_lock_user(user_id: Any) -> Any:  # noqa: ANN401
        if user_id == editor.pk:
            started.set()
            assert go.wait(timeout=10)
        return real_lock_user(user_id)

    def paused_notify(user_id: Any, reason: Any) -> None:  # noqa: ANN401
        if user_id == editor.pk:
            checked.set()
            assert finish.wait(timeout=10)
        real_notify(user_id, reason)

    monkeypatch.setattr("apps.accounts.services.lock_user", paused_lock_user)
    monkeypatch.setattr("apps.accounts.services.notify_user", paused_notify)

    editor_off = Worker(lambda: accounts.deactivate_user(editor.pk))
    editor_off.start()
    assert started.wait(timeout=10)
    promotion = Worker(
        lambda: services.change_member_role(
            workspace_id=workspace.pk, actor=promoter, user_id=editor.pk, role=Role.OWNER
        )
    )
    promotion.start()
    time.sleep(SETTLE_SECONDS)
    go.set()
    assert checked.wait(timeout=10)
    promoter_off = Worker(lambda: accounts.deactivate_user(promoter.pk))
    promoter_off.start()
    time.sleep(SETTLE_SECONDS)
    finish.set()

    assert _outcome(editor_off.finish()) == "ok"
    assert _outcome(promotion.finish()) == "ok"
    assert _outcome(promoter_off.finish()) == Reason.LAST_OWNER
    assert _active(promoter)
    assert _active_owners(workspace) == 1
