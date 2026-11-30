"""Ownership transfer racing other member changes on real connections.

The transfer locks the workspace row first, like every member change, account
deactivation and workspace deletion, so each race serialises: whichever side
takes the workspace lock first commits, the other waits and then re-checks
the committed state. No interleaving leaves a workspace without an active
owner (the deferred owner trigger would refuse the commit anyway).

Each ordered race pauses the first side while it holds its locks, starts the
second, checks that the second waits, then lets both finish.
"""

from __future__ import annotations

import importlib
import threading
import time
from typing import TYPE_CHECKING, Any

import pytest
from django.db import connection

from apps.accounts import services as accounts
from apps.accounts.models import User
from apps.accounts.tests.factories import UserFactory
from apps.workspaces import services
from apps.workspaces.models import Membership, Role, Workspace
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory
from common.exceptions import DomainError

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

    from pytest_django.fixtures import Settings

pytestmark = pytest.mark.django_db(transaction=True)

# Long enough for a blocked lock wait to be observable, short enough for CI.
SETTLE_SECONDS = 0.5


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


class Worker(threading.Thread):
    """Run ``target`` on its own database connection and keep its outcome."""

    def __init__(self, target: Callable[[], Any]) -> None:
        super().__init__(daemon=True)
        self._target_fn = target
        self.error: BaseException | None = None

    def run(self) -> None:
        try:
            self._target_fn()
        except BaseException as error:  # noqa: BLE001 - reported to the test thread
            self.error = error
        finally:
            connection.close()

    def finish(self, timeout: float = 30) -> Worker:
        self.join(timeout)
        assert not self.is_alive(), "worker did not finish (lock wait or deadlock)"
        return self

    @property
    def outcome(self) -> str:
        """``ok`` for a success, the reason of a refusal; anything else fails the test."""
        if self.error is None:
            return "ok"
        if isinstance(self.error, DomainError):
            return self.error.reason
        raise self.error


class Hold:
    """Pause one worker inside its transaction, after it has taken its locks.

    Transfers, removals and deletions pause where they publish their
    revocation (the last step before commit); deactivation pauses at its user
    lock, which it takes after every workspace lock.
    """

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.worker: Worker | None = None
        self.holding = threading.Event()
        self.resume = threading.Event()
        for target in (
            "apps.workspaces.services.notify_user",
            "apps.workspaces.services.notify_users",
            "apps.accounts.services.lock_user",
        ):
            monkeypatch.setattr(target, self._paused(_resolve(target)))

    def _paused(self, real: Callable[..., Any]) -> Callable[..., Any]:
        def paused(*args: Any) -> Any:  # noqa: ANN401
            if threading.current_thread() is self.worker and not self.holding.is_set():
                self.holding.set()
                assert self.resume.wait(timeout=10)
            return real(*args)

        return paused

    def first(self, worker: Worker) -> None:
        """Start ``worker`` and wait until it holds its locks."""
        self.worker = worker
        worker.start()
        assert self.holding.wait(timeout=10), "the first side never reached its pause"

    def then(self, worker: Worker) -> None:
        """Start ``worker``, check that it waits for the first one, then release both."""
        worker.start()
        time.sleep(SETTLE_SECONDS)
        assert worker.is_alive(), "the second side must wait for the first one's locks"
        self.resume.set()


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


def _transfer(workspace: Workspace, actor: User, recipient: User) -> Worker:
    return Worker(
        lambda: services.transfer_ownership(
            workspace_id=workspace.pk, actor=actor, user_id=recipient.pk, own_role=Role.EDITOR
        )
    )


def _run(hold: Hold, first: Worker, second: Worker) -> tuple[str, str]:
    hold.first(first)
    hold.then(second)
    return first.finish().outcome, second.finish().outcome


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
            services.transfer_ownership(
                workspace_id=workspace.pk, actor=actor, user_id=recipient.pk, own_role=Role.EDITOR
            )

        return Worker(run)

    workers = [transfer(first, second), transfer(second, first)]
    for worker in workers:
        worker.start()

    assert [worker.finish().outcome for worker in workers] == ["ok", "ok"]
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

    outcomes = _run(
        hold, _transfer(workspace, owner, recipient), _transfer(workspace, owner, other)
    )

    assert outcomes == ("ok", "FORBIDDEN")
    assert _roles(workspace) == {owner.pk: "editor", recipient.pk: "owner", other.pk: "editor"}
    assert _active_owners(workspace) == 1


# ---------------------------------------------------------------- transfer vs deactivation


def test_transfer_first_then_the_recipient_cannot_be_deactivated(
    solo: tuple[Workspace, User, User], hold: Hold
) -> None:
    workspace, owner, recipient = solo
    deactivation = Worker(lambda: accounts.deactivate_user(recipient.pk))

    outcomes = _run(hold, _transfer(workspace, owner, recipient), deactivation)

    assert outcomes == ("ok", "LAST_OWNER")
    assert User.objects.get(pk=recipient.pk).is_active
    assert _roles(workspace)[recipient.pk] == "owner"
    assert _active_owners(workspace) == 1


def test_deactivation_first_then_the_transfer_is_refused(
    solo: tuple[Workspace, User, User], hold: Hold
) -> None:
    workspace, owner, recipient = solo
    deactivation = Worker(lambda: accounts.deactivate_user(recipient.pk))

    outcomes = _run(hold, deactivation, _transfer(workspace, owner, recipient))

    assert outcomes == ("ok", "INACTIVE_USER")
    assert _roles(workspace)[owner.pk] == "owner"
    assert _active_owners(workspace) == 1


# ---------------------------------------------------------------- transfer vs removal


def test_transfer_first_then_the_new_sole_owner_cannot_leave(
    solo: tuple[Workspace, User, User], hold: Hold
) -> None:
    workspace, owner, recipient = solo
    leave = Worker(
        lambda: services.remove_member(
            workspace_id=workspace.pk, actor=recipient, user_id=recipient.pk
        )
    )

    outcomes = _run(hold, _transfer(workspace, owner, recipient), leave)

    assert outcomes == ("ok", "LAST_OWNER")
    assert _roles(workspace)[recipient.pk] == "owner"
    assert _active_owners(workspace) == 1


def test_recipient_leaves_first_then_the_transfer_finds_no_member(
    solo: tuple[Workspace, User, User], hold: Hold
) -> None:
    workspace, owner, recipient = solo
    leave = Worker(
        lambda: services.remove_member(
            workspace_id=workspace.pk, actor=recipient, user_id=recipient.pk
        )
    )

    outcomes = _run(hold, leave, _transfer(workspace, owner, recipient))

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
    removal = Worker(
        lambda: services.remove_member(
            workspace_id=workspace.pk, actor=second, user_id=recipient.pk
        )
    )

    outcomes = _run(hold, _transfer(workspace, first, recipient), removal)

    assert outcomes == ("ok", "ok")
    assert _roles(workspace) == {first.pk: "editor", second.pk: "owner"}
    assert _active_owners(workspace) == 1


# ---------------------------------------------------------------- transfer vs deletion


def test_transfer_first_then_the_former_owner_cannot_delete(
    solo: tuple[Workspace, User, User], hold: Hold
) -> None:
    workspace, owner, recipient = solo
    deletion = Worker(lambda: services.delete_workspace(workspace_id=workspace.pk, actor=owner))

    outcomes = _run(hold, _transfer(workspace, owner, recipient), deletion)

    assert outcomes == ("ok", "FORBIDDEN")
    assert Workspace.objects.filter(pk=workspace.pk).exists()
    assert _active_owners(workspace) == 1


def test_deletion_first_then_the_transfer_finds_no_workspace(
    pair: tuple[Workspace, User, User], hold: Hold
) -> None:
    workspace, first, second = pair
    recipient = User.objects.get(memberships__workspace=workspace, memberships__role=Role.EDITOR)
    deletion = Worker(lambda: services.delete_workspace(workspace_id=workspace.pk, actor=second))

    outcomes = _run(hold, deletion, _transfer(workspace, first, recipient))

    assert outcomes == ("ok", "NOT_FOUND")
    assert not Workspace.objects.filter(pk=workspace.pk).exists()
    assert not Membership.objects.filter(workspace_id=workspace.pk).exists()
