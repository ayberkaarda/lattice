"""Ownership transfer racing other member changes and map writes on real connections.

The transfer locks the workspace row first, like every member change, account
deactivation and workspace deletion, so each race serialises: whichever side
takes the workspace lock first commits, the other waits and then re-checks
the committed state. No interleaving leaves a workspace without an active
owner (the deferred owner trigger would refuse the commit anyway).

Each ordered race pauses the first side while it holds its locks, starts the
second, waits until PostgreSQL reports the second blocked by another session
(``pg_blocking_pids``), then lets both finish.
"""

from __future__ import annotations

import importlib
import threading
import time
from typing import TYPE_CHECKING, Any

import pytest

from apps.accounts import services as accounts
from apps.accounts.models import User
from apps.accounts.tests.factories import UserFactory
from apps.maps import services as maps
from apps.maps.models import Map
from apps.maps.tests.concurrency import Worker, wait_for, wait_until_blocked
from apps.workspaces import services
from apps.workspaces.models import Membership, Role, Workspace
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory
from common.exceptions import DomainError

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

    from pytest_django.fixtures import Settings

    Call = Callable[[], object]

pytestmark = pytest.mark.django_db(transaction=True)


@pytest.fixture(autouse=True)
def _patient_locks(settings: Settings) -> None:
    """These races hold locks on purpose and assert that the other side waits, not gives up."""
    settings.LATTICE_DB_LOCK_TIMEOUT_MS = 15_000
    settings.LATTICE_DB_STATEMENT_TIMEOUT_MS = 20_000


@pytest.fixture(autouse=True)
def _no_ownerless_workspace(transactional_db: None) -> Iterator[None]:  # noqa: ARG001
    """After every race, each remaining workspace still has an owner (the database rule)."""
    yield
    ownerless = Workspace.objects.exclude(memberships__role=Role.OWNER).values_list("pk", flat=True)
    assert list(ownerless) == []


def _outcome(worker: Worker | None) -> str:
    """``ok`` for a success, the reason of a refusal; anything else fails the test."""
    assert worker is not None
    if worker.error is None:
        return "ok"
    if isinstance(worker.error, DomainError):
        return worker.error.reason
    raise worker.error


class Hold:
    """Pause the first side inside its transaction, after it has taken its locks.

    Transfers, removals and deletions pause where they publish their
    revocation (the last step before commit); deactivation pauses at its user
    lock, which it takes after every workspace lock; a map write pauses at the
    map save, holding its membership share and its map lock.
    """

    PAUSE_POINTS = (
        "apps.workspaces.services.notify_user",
        "apps.workspaces.services.notify_users",
        "apps.accounts.services.lock_user",
    )

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self._local = threading.local()
        self.holding = threading.Event()
        self.resume = threading.Event()
        for target in self.PAUSE_POINTS:
            monkeypatch.setattr(target, self._paused(_resolve(target)))
        monkeypatch.setattr(Map, "save", self._paused(Map.save))

    def _paused(self, real: Callable[..., Any]) -> Callable[..., Any]:
        def paused(*args: Any, **kwargs: Any) -> Any:  # noqa: ANN401
            if getattr(self._local, "first", False) and not self.holding.is_set():
                self.holding.set()
                assert self.resume.wait(timeout=20)
            return real(*args, **kwargs)

        return paused

    def run(self, first: Call, second: Call) -> tuple[str, str]:
        """Run ``first`` up to its pause, block ``second`` behind it, then finish both."""

        def marked() -> object:
            self._local.first = True
            return first()

        leader = Worker(marked).start()
        follower: Worker | None = None
        try:
            wait_for(self.holding)
            follower = Worker(second).start()
            assert follower.pid is not None
            wait_until_blocked(follower.pid)
        finally:
            self.resume.set()
            leader.join()
            if follower is not None:
                follower.join()
        return _outcome(leader), _outcome(follower)


def _resolve(dotted: str) -> Callable[..., Any]:
    module, name = dotted.rsplit(".", 1)
    found: Callable[..., Any] = getattr(importlib.import_module(module), name)
    return found


def _active_owners(workspace: Workspace) -> int:
    return Membership.objects.filter(
        workspace=workspace, role=Role.OWNER, user__is_active=True
    ).count()


def _roles(workspace: Workspace) -> dict[object, str]:
    return dict(Membership.objects.filter(workspace=workspace).values_list("user_id", "role"))


def _transfer(
    workspace: Workspace, actor: User, recipient: User, own_role: Role = Role.EDITOR
) -> Call:
    return lambda: services.transfer_ownership(
        workspace_id=workspace.pk, actor=actor, user_id=recipient.pk, own_role=own_role
    )


def _leave(workspace: Workspace, member: User) -> Call:
    return lambda: services.remove_member(
        workspace_id=workspace.pk, actor=member, user_id=member.pk
    )


def _remove(workspace: Workspace, actor: User, member: User) -> Call:
    return lambda: services.remove_member(workspace_id=workspace.pk, actor=actor, user_id=member.pk)


def _delete(workspace: Workspace, actor: User) -> Call:
    return lambda: services.delete_workspace(workspace_id=workspace.pk, actor=actor)


def _deactivate(user: User) -> Call:
    return lambda: accounts.deactivate_user(user.pk)


@pytest.fixture
def hold(monkeypatch: pytest.MonkeyPatch) -> Hold:
    return Hold(monkeypatch)


@pytest.fixture
def solo() -> tuple[Workspace, User, User]:
    """One owner, the recipient (an editor) and another editor."""
    owner = UserFactory.create()
    recipient = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)
    MembershipFactory.create(workspace=workspace, user=recipient, role=Role.EDITOR)
    MembershipFactory.create(workspace=workspace, role=Role.EDITOR)
    return workspace, owner, recipient


@pytest.fixture
def pair() -> tuple[Workspace, User, User]:
    """Two owners and an editor."""
    first = UserFactory.create()
    second = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=first)
    MembershipFactory.create(workspace=workspace, user=second, role=Role.OWNER)
    MembershipFactory.create(workspace=workspace, role=Role.EDITOR)
    return workspace, first, second


# ---------------------------------------------------------------- transfer vs transfer


def test_two_owners_transferring_to_each_other_serialise(
    pair: tuple[Workspace, User, User], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Both succeed one after the other; the later one hands ownership back.

    The second transfer re-checks its caller under the workspace lock: the
    first one only demoted its own caller, so the second caller is still an
    owner and its transfer is valid. The workspace ends with one owner.
    """
    workspace, first, second = pair
    real = services._lock_workspace  # noqa: SLF001
    barrier = threading.Barrier(2)

    def slow_lock(workspace_id: Any) -> Any:  # noqa: ANN401
        locked = real(workspace_id)
        time.sleep(0.2)
        return locked

    monkeypatch.setattr(services, "_lock_workspace", slow_lock)

    def transfer(actor: User, recipient: User) -> Worker:
        def run() -> None:
            barrier.wait(timeout=10)
            _transfer(workspace, actor, recipient)()

        return Worker(run)

    workers = [transfer(first, second).start(), transfer(second, first).start()]

    assert [_outcome(worker.join()) for worker in workers] == ["ok", "ok"]
    roles = _roles(workspace)
    assert sorted((roles[first.pk], roles[second.pk])) == ["editor", "owner"]
    assert _active_owners(workspace) == 1


def test_one_owner_transferring_twice_at_once(
    solo: tuple[Workspace, User, User], hold: Hold
) -> None:
    """The second hand-over finds its caller already demoted and is refused (403)."""
    workspace, owner, recipient = solo
    other = User.objects.exclude(pk=recipient.pk).get(
        memberships__workspace=workspace, memberships__role=Role.EDITOR
    )

    outcomes = hold.run(_transfer(workspace, owner, recipient), _transfer(workspace, owner, other))

    assert outcomes == ("ok", "FORBIDDEN")
    assert _roles(workspace) == {owner.pk: "editor", recipient.pk: "owner", other.pk: "editor"}
    assert _active_owners(workspace) == 1


# ---------------------------------------------------------------- transfer vs deactivation


def test_transfer_first_then_the_recipient_cannot_be_deactivated(
    solo: tuple[Workspace, User, User], hold: Hold
) -> None:
    workspace, owner, recipient = solo
    deactivation = _deactivate(recipient)

    outcomes = hold.run(_transfer(workspace, owner, recipient), deactivation)

    assert outcomes == ("ok", "LAST_OWNER")
    assert User.objects.get(pk=recipient.pk).is_active
    assert _roles(workspace)[recipient.pk] == "owner"
    assert _active_owners(workspace) == 1


def test_deactivation_first_then_the_transfer_is_refused(
    solo: tuple[Workspace, User, User], hold: Hold
) -> None:
    workspace, owner, recipient = solo
    deactivation = _deactivate(recipient)

    outcomes = hold.run(deactivation, _transfer(workspace, owner, recipient))

    assert outcomes == ("ok", "INACTIVE_USER")
    assert _roles(workspace)[owner.pk] == "owner"
    assert _active_owners(workspace) == 1


# ---------------------------------------------------------------- transfer vs removal


def test_transfer_first_then_the_new_sole_owner_cannot_leave(
    solo: tuple[Workspace, User, User], hold: Hold
) -> None:
    workspace, owner, recipient = solo
    leave = _leave(workspace, recipient)

    outcomes = hold.run(_transfer(workspace, owner, recipient), leave)

    assert outcomes == ("ok", "LAST_OWNER")
    assert _roles(workspace)[recipient.pk] == "owner"
    assert _active_owners(workspace) == 1


def test_recipient_leaves_first_then_the_transfer_finds_no_member(
    solo: tuple[Workspace, User, User], hold: Hold
) -> None:
    workspace, owner, recipient = solo
    leave = _leave(workspace, recipient)

    outcomes = hold.run(leave, _transfer(workspace, owner, recipient))

    assert outcomes == ("ok", "NOT_FOUND")
    assert recipient.pk not in _roles(workspace)
    assert _roles(workspace)[owner.pk] == "owner"
    assert _active_owners(workspace) == 1


def test_co_owner_removes_the_recipient_after_the_transfer(
    pair: tuple[Workspace, User, User], hold: Hold
) -> None:
    """The new owner is not the last active one, so a co-owner may still remove them."""
    workspace, first, second = pair
    recipient = User.objects.get(memberships__workspace=workspace, memberships__role=Role.EDITOR)
    removal = _remove(workspace, second, recipient)

    outcomes = hold.run(_transfer(workspace, first, recipient), removal)

    assert outcomes == ("ok", "ok")
    assert _roles(workspace) == {first.pk: "editor", second.pk: "owner"}
    assert _active_owners(workspace) == 1


# ---------------------------------------------------------------- transfer vs deletion


def test_transfer_first_then_the_former_owner_cannot_delete(
    solo: tuple[Workspace, User, User], hold: Hold
) -> None:
    workspace, owner, recipient = solo
    deletion = _delete(workspace, owner)

    outcomes = hold.run(_transfer(workspace, owner, recipient), deletion)

    assert outcomes == ("ok", "FORBIDDEN")
    assert Workspace.objects.filter(pk=workspace.pk).exists()
    assert _active_owners(workspace) == 1


def test_deletion_first_then_the_transfer_finds_no_workspace(
    pair: tuple[Workspace, User, User], hold: Hold
) -> None:
    workspace, first, second = pair
    recipient = User.objects.get(memberships__workspace=workspace, memberships__role=Role.EDITOR)
    deletion = _delete(workspace, second)

    outcomes = hold.run(deletion, _transfer(workspace, first, recipient))

    assert outcomes == ("ok", "NOT_FOUND")
    assert not Workspace.objects.filter(pk=workspace.pk).exists()
    assert not Membership.objects.filter(workspace_id=workspace.pk).exists()


# ---------------------------------------------------------------- caller deactivated meanwhile


def test_caller_deactivated_first_cannot_transfer(
    pair: tuple[Workspace, User, User], hold: Hold
) -> None:
    """Deactivation commits (another active owner remains); the queued transfer finds no caller.

    A deactivated user is treated as a non-member by every authorization
    query, so the transfer is refused as NOT_FOUND, not FORBIDDEN.
    """
    workspace, first, second = pair
    recipient = User.objects.get(memberships__workspace=workspace, memberships__role=Role.EDITOR)

    outcomes = hold.run(_deactivate(first), _transfer(workspace, first, recipient))

    assert outcomes == ("ok", "NOT_FOUND")
    assert not User.objects.get(pk=first.pk).is_active
    assert _roles(workspace) == {first.pk: "owner", second.pk: "owner", recipient.pk: "editor"}
    assert _active_owners(workspace) == 1


# ---------------------------------------------------------------- transfer vs map writes


@pytest.fixture
def board(solo: tuple[Workspace, User, User]) -> tuple[Workspace, User, User, Map]:
    workspace, owner, recipient = solo
    return (
        workspace,
        owner,
        recipient,
        maps.create_map(workspace_id=workspace.pk, actor=owner, title="Plan"),
    )


def _rename(board: Map, actor: User) -> Call:
    return lambda: maps.rename_map(map_id=board.pk, actor=actor, title="Renamed")


def test_map_write_in_flight_commits_before_the_transfer(
    board: tuple[Workspace, User, User, Map], hold: Hold
) -> None:
    """The writer's membership share makes the transfer wait for it."""
    workspace, owner, recipient, plan = board

    outcomes = hold.run(_rename(plan, owner), _transfer(workspace, owner, recipient, Role.VIEWER))

    assert outcomes == ("ok", "ok")
    assert Map.objects.get(pk=plan.pk).title == "Renamed"
    assert _roles(workspace)[owner.pk] == "viewer"


def test_map_write_after_stepping_down_to_viewer_is_refused(
    board: tuple[Workspace, User, User, Map], hold: Hold
) -> None:
    """The write waits for the transfer, then sees the committed viewer role."""
    workspace, owner, recipient, plan = board

    outcomes = hold.run(_transfer(workspace, owner, recipient, Role.VIEWER), _rename(plan, owner))

    assert outcomes == ("ok", "FORBIDDEN")
    assert Map.objects.get(pk=plan.pk).title == "Plan"
    assert _roles(workspace)[owner.pk] == "viewer"
