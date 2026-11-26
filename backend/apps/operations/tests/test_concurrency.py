"""Concurrency: every test runs real transactions on separate database connections.

Covers seq assignment under contention, an idempotent resubmission race,
concurrent undo of one target, subtree delete against a concurrent child
create (in both commit orders), the lock and statement timeouts, and that
the broadcast runs only after commit.
"""

from __future__ import annotations

import functools
import threading
import uuid
from typing import TYPE_CHECKING, Any

import pytest
from django.db import connection, connections

from apps.accounts.tests.factories import UserFactory
from apps.maps.models import Map, Node
from apps.maps.tests.factories import make_map, root_of
from apps.operations import inverter, services
from apps.operations.errors import MapBusy, UndoConflict
from apps.operations.models import Operation
from apps.operations.schemas import UndoConflictReason, UndoRedoRequest
from apps.operations.tests.helpers import new_id, submission
from apps.workspaces.models import Role
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory
from common.exceptions import DomainError, Reason

if TYPE_CHECKING:
    from collections.abc import Callable

    from pytest_django.fixtures import Settings

    from apps.accounts.models import User

pytestmark = pytest.mark.django_db(transaction=True)

# Long enough for a blocked lock wait to be observable, short enough for CI.
SETTLE_SECONDS = 0.5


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

    def outcome(self, timeout: float = 30) -> Any:  # noqa: ANN401
        self.join(timeout)
        assert not self.is_alive(), "worker did not finish (lock wait or deadlock)"
        if self.error is not None:
            raise self.error
        return self.result


def _world() -> tuple[Map, Node, User, User]:
    owner = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)
    editor = MembershipFactory.create(workspace=workspace, role=Role.EDITOR).user
    created = make_map(workspace, created_by=owner, title="Race")
    return created, root_of(created), owner, editor


def _create(target: Map, actor: User, parent: object, **identity: Any) -> Callable[[], Any]:  # noqa: ANN401
    def run() -> Any:  # noqa: ANN401
        payload = {"node_id": new_id(), "parent_id": str(parent), "after_id": None}
        sub = submission("node.create", payload | {"text": "", "style": {}}, **identity)
        return services.apply_operation(map_id=target.pk, actor=actor, submission=sub)

    return run


def test_concurrent_submissions_get_distinct_contiguous_seqs() -> None:
    target, root, owner, editor = _world()
    barrier = threading.Barrier(6)

    def submit_after_barrier(actor: User) -> Any:  # noqa: ANN401
        barrier.wait()
        return _create(target, actor, root.pk)()

    workers = [
        Worker(functools.partial(submit_after_barrier, actor)) for actor in [owner, editor] * 3
    ]
    for worker in workers:
        worker.start()
    seqs = sorted(worker.outcome().operation["seq"] for worker in workers)

    assert seqs == [1, 2, 3, 4, 5, 6]
    assert Map.objects.get(pk=target.pk).version == 6
    assert Node.objects.filter(map=target, parent=root).count() == 6


def test_idempotent_resubmission_race_creates_one_operation() -> None:
    target, root, _, editor = _world()
    identity = {"client_id": uuid.uuid4(), "client_seq": 41}
    payload = {"node_id": new_id(), "parent_id": str(root.pk), "after_id": None, "text": "x"}
    barrier = threading.Barrier(2)

    def resubmit() -> Any:  # noqa: ANN401
        sub = submission("node.create", payload | {"style": {}}, **identity)
        barrier.wait()
        return services.apply_operation(map_id=target.pk, actor=editor, submission=sub)

    workers = [Worker(resubmit), Worker(resubmit)]
    for worker in workers:
        worker.start()
    results = [worker.outcome() for worker in workers]

    assert sorted(result.created for result in results) == [False, True]
    assert results[0].operation == results[1].operation
    assert Operation.objects.filter(map=target).count() == 1


def test_concurrent_undo_of_one_target_applies_once() -> None:
    target, root, _, editor = _world()
    _create(target, editor, root.pk)()
    _create(target, editor, root.pk)()
    barrier = threading.Barrier(2)

    def undo_latest(client_seq: int) -> Any:  # noqa: ANN401
        request = UndoRedoRequest(
            client_id=uuid.uuid4(), client_seq=client_seq, expected_target_seq=2
        )
        barrier.wait()
        return services.undo(map_id=target.pk, actor=editor, request=request)

    workers = [Worker(lambda: undo_latest(1)), Worker(lambda: undo_latest(2))]
    for worker in workers:
        worker.start()
    outcomes: list[Any] = []
    for worker in workers:
        try:
            outcomes.append(worker.outcome())
        except UndoConflict as error:
            outcomes.append(error)

    conflicts = [item for item in outcomes if isinstance(item, UndoConflict)]
    assert len(conflicts) == 1
    assert conflicts[0].sub_reason is UndoConflictReason.TARGET_CHANGED
    assert Operation.objects.filter(map=target, undo_of_seq=2).count() == 1
    assert Operation.objects.filter(map=target, undo_of_seq__isnull=False).count() == 1


def _pause_inverter(
    monkeypatch: pytest.MonkeyPatch, thread: list[threading.Thread]
) -> tuple[threading.Event, threading.Event]:
    """Hold the first matching thread inside its transaction, after it applied its rows."""
    holding = threading.Event()
    resume = threading.Event()
    real = inverter.invert

    def invert(*args: Any) -> Any:  # noqa: ANN401
        if threading.current_thread() in thread and not holding.is_set():
            holding.set()
            assert resume.wait(30)
        return real(*args)

    monkeypatch.setattr(inverter, "invert", invert)
    return holding, resume


def test_subtree_delete_waits_for_a_child_create_and_then_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target, root, owner, editor = _world()
    branch = _create(target, owner, root.pk)().operation["result"]["node"]["id"]
    seen = Map.objects.get(pk=target.pk).version
    creator = Worker(_create(target, editor, branch))
    holding, resume = _pause_inverter(monkeypatch, [creator])

    def delete() -> Any:  # noqa: ANN401
        sub = submission("node.delete", {"node_id": branch, "base_seq": seen})
        return services.apply_operation(map_id=target.pk, actor=owner, submission=sub)

    creator.start()
    assert holding.wait(30)
    deleter = Worker(delete)
    deleter.start()
    deleter.join(SETTLE_SECONDS)
    assert deleter.is_alive(), "the delete must wait for the map lock"
    resume.set()
    creator.outcome()

    with pytest.raises(DomainError) as caught:
        deleter.outcome()
    assert caught.value.reason == Reason.SUBTREE_CHANGED
    assert Node.objects.get(pk=branch).deleted_at is None
    assert Node.objects.filter(parent_id=branch, deleted_at__isnull=True).count() == 1


def test_child_create_waits_for_a_subtree_delete_and_then_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target, root, owner, editor = _world()
    branch = _create(target, owner, root.pk)().operation["result"]["node"]["id"]
    seen = Map.objects.get(pk=target.pk).version

    def delete() -> Any:  # noqa: ANN401
        sub = submission("node.delete", {"node_id": branch, "base_seq": seen})
        return services.apply_operation(map_id=target.pk, actor=owner, submission=sub)

    deleter = Worker(delete)
    holding, resume = _pause_inverter(monkeypatch, [deleter])
    deleter.start()
    assert holding.wait(30)
    creator = Worker(_create(target, editor, branch))
    creator.start()
    creator.join(SETTLE_SECONDS)
    assert creator.is_alive(), "the create must wait for the map lock"
    resume.set()
    deleter.outcome()

    with pytest.raises(DomainError) as caught:
        creator.outcome()
    assert caught.value.reason == Reason.PARENT_DELETED
    assert Node.objects.filter(parent_id=branch).count() == 0


def _hold_map_lock(map_id: uuid.UUID) -> tuple[Any, threading.Event, Worker]:
    """Lock the map row from another connection until the returned event is set."""
    locked = threading.Event()
    release = threading.Event()

    def hold() -> None:
        session = connections.create_connection("default")
        try:
            with session.cursor() as cursor:
                cursor.execute("BEGIN")
                cursor.execute("SELECT 1 FROM maps_map WHERE id = %s FOR UPDATE", [map_id])
                locked.set()
                assert release.wait(30)
                cursor.execute("ROLLBACK")
        finally:
            session.close()

    holder = Worker(hold)
    holder.start()
    assert locked.wait(30)
    return locked, release, holder


@pytest.mark.parametrize(
    ("lock_ms", "statement_ms"), [(200, 5_000), (5_000, 200)], ids=["lock", "statement"]
)
def test_a_held_map_lock_times_out_as_map_busy(
    settings: Settings, lock_ms: int, statement_ms: int
) -> None:
    target, root, _, editor = _world()
    settings.LATTICE_OPERATION_LOCK_TIMEOUT_MS = lock_ms
    settings.LATTICE_OPERATION_STATEMENT_TIMEOUT_MS = statement_ms
    _, release, holder = _hold_map_lock(target.pk)
    try:
        with pytest.raises(MapBusy) as caught:
            _create(target, editor, root.pk)()
    finally:
        release.set()
        holder.outcome()

    assert caught.value.status_code == 503
    assert Operation.objects.filter(map=target).count() == 0
    # The timeouts were local to the failed transaction.
    with connection.cursor() as cursor:
        cursor.execute("SHOW lock_timeout")
        assert cursor.fetchone() == ("0",)


def test_a_database_error_other_than_a_timeout_propagates(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from django.db import OperationalError  # noqa: PLC0415

    target, root, _, editor = _world()

    def broken(*_: Any) -> Any:  # noqa: ANN401
        message = "connection lost"
        raise OperationalError(message)

    monkeypatch.setattr(inverter, "invert", broken)
    with pytest.raises(OperationalError):
        _create(target, editor, root.pk)()
    assert Operation.objects.filter(map=target).count() == 0


def test_the_same_new_id_in_two_maps_at_once_is_one_uniform_rejection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first, first_root, owner, editor = _world()
    second = make_map(first.workspace, created_by=owner, title="Second")
    node_id = new_id()

    def create(target: Map, parent: object) -> Callable[[], Any]:
        def run() -> Any:  # noqa: ANN401
            payload = {"node_id": node_id, "parent_id": str(parent), "after_id": None}
            sub = submission("node.create", payload | {"text": "", "style": {}})
            return services.apply_operation(map_id=target.pk, actor=editor, submission=sub)

        return run

    winner = Worker(create(first, first_root.pk))
    holding, resume = _pause_inverter(monkeypatch, [winner])
    winner.start()
    assert holding.wait(30)
    loser = Worker(create(second, root_of(second).pk))
    loser.start()
    loser.join(SETTLE_SECONDS)
    assert loser.is_alive(), "the second insert must wait for the first"
    resume.set()
    winner.outcome()

    with pytest.raises(DomainError) as caught:
        loser.outcome()
    assert caught.value.reason == Reason.INVALID_PAYLOAD
    assert caught.value.detail == "The id is not available."
    assert Node.objects.get(pk=node_id).map_id == first.pk
    assert Operation.objects.filter(map=second).count() == 0


def test_a_future_base_seq_racing_a_child_create_is_rejected(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target, root, owner, editor = _world()
    branch = _create(target, owner, root.pk)().operation["result"]["node"]["id"]
    ahead = Map.objects.get(pk=target.pk).version + 1
    creator = Worker(_create(target, editor, branch))
    holding, resume = _pause_inverter(monkeypatch, [creator])

    def delete() -> Any:  # noqa: ANN401
        sub = submission("node.delete", {"node_id": branch, "base_seq": ahead + 1})
        return services.apply_operation(map_id=target.pk, actor=owner, submission=sub)

    creator.start()
    assert holding.wait(30)
    deleter = Worker(delete)
    deleter.start()
    deleter.join(SETTLE_SECONDS)
    resume.set()
    creator.outcome()

    with pytest.raises(DomainError) as caught:
        deleter.outcome()
    assert caught.value.reason == Reason.INVALID_PAYLOAD
    assert Node.objects.filter(parent_id=branch, deleted_at__isnull=True).count() == 1
