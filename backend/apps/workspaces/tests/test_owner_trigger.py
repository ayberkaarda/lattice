"""The database owner invariant holds without the service-layer locks.

Raw database sessions bypass the services: two of them demote or remove
distinct owners of one workspace and force their deferred owner checks before
either commits. At most one may commit, and the workspace must keep an owner,
at every isolation level. Deleting a workspace stays possible while another
session touches its owners, and a lock-order deadlock between an (unsupported)
direct writer and a service aborts one side without losing the last owner.
"""

from __future__ import annotations

import threading
import time
from typing import TYPE_CHECKING, Any

import pytest
from django.db import connection, connections
from django.db.utils import DatabaseError

from apps.accounts.tests.factories import UserFactory
from apps.workspaces import services
from apps.workspaces.models import Membership, Role, Workspace
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory
from common.db import ResourceBusy
from common.exceptions import DomainPermissionDenied

if TYPE_CHECKING:
    import uuid

    from django.db.backends.base.base import BaseDatabaseWrapper

    from apps.accounts.models import User

Statements = list[tuple[str, list[Any]]]

DEMOTE = "UPDATE workspaces_membership SET role = 'editor' WHERE id = %s"
REMOVE = "DELETE FROM workspaces_membership WHERE id = %s"
DEMOTE_USER = (
    "UPDATE workspaces_membership SET role = 'viewer' WHERE workspace_id = %s AND user_id = %s"
)


def _session() -> BaseDatabaseWrapper:
    wrapper = connections.create_connection("default")
    wrapper.ensure_connection()
    return wrapper


def _pid(session: BaseDatabaseWrapper) -> int:
    with session.cursor() as cursor:
        cursor.execute("SELECT pg_backend_pid()")
        row = cursor.fetchone()
    assert row is not None
    return int(row[0])


def _wait_until_blocked(pid: int) -> None:
    """Wait until backend ``pid`` waits for a lock held by another session."""
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        with connection.cursor() as cursor:
            cursor.execute("SELECT cardinality(pg_blocking_pids(%s)) > 0", [pid])
            row = cursor.fetchone()
        if row is not None and row[0]:
            return
        time.sleep(0.02)
    pytest.fail(f"backend {pid} never blocked")


def _sqlstate(error: BaseException | None) -> str | None:
    """The SQLSTATE behind ``error`` (through ``ResourceBusy`` and Django's wrapper)."""
    while error is not None:
        state = getattr(error, "sqlstate", None)
        if state is not None:
            return str(state)
        error = error.__cause__
    return None


def _two_owners() -> tuple[Workspace, User, User]:
    first, second = UserFactory.create(), UserFactory.create()
    workspace = WorkspaceFactory.create(owner=first)
    MembershipFactory.create(workspace=workspace, user=second, role=Role.OWNER)
    return workspace, first, second


class _Background:
    """Run statements on a separate session in a thread and record the outcome."""

    def __init__(self, statements: Statements) -> None:
        self.statements = statements
        self.pid: int | None = None
        self.error: BaseException | None = None
        self._started = threading.Event()
        self._thread = threading.Thread(target=self._run)

    def _run(self) -> None:
        session = _session()
        try:
            self.pid = _pid(session)
            self._started.set()
            with session.cursor() as cursor:
                for sql, params in self.statements:
                    cursor.execute(sql, params)
        except DatabaseError as error:
            self.error = error
            with session.cursor() as cursor:
                cursor.execute("ROLLBACK")
        finally:
            self._started.set()
            session.close()

    def start(self) -> int:
        """Start the thread and return its backend pid."""
        self._thread.start()
        assert self._started.wait(timeout=10)
        assert self.pid is not None
        return self.pid

    def join(self) -> None:
        """Wait for the thread to finish."""
        self._thread.join(timeout=30)
        assert not self._thread.is_alive()


def _demote_and_commit(
    statement: str,
    isolation: str,
    membership_id: uuid.UUID,
    updated: threading.Barrier,
    errors: list[BaseException],
) -> None:
    session = _session()
    try:
        with session.cursor() as cursor:
            cursor.execute(f"BEGIN ISOLATION LEVEL {isolation}")
            cursor.execute(statement, [membership_id])
            # Both demotions are written before either session checks or commits.
            updated.wait(timeout=10)
            cursor.execute("SET CONSTRAINTS ALL IMMEDIATE")
            cursor.execute("COMMIT")
    except DatabaseError as error:
        errors.append(error)
        with session.cursor() as cursor:
            cursor.execute("ROLLBACK")
    finally:
        session.close()


@pytest.mark.parametrize("statement", [DEMOTE, REMOVE], ids=["demote", "remove"])
@pytest.mark.parametrize("isolation", ["READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"])
def test_concurrent_direct_owner_changes_keep_an_owner(
    transactional_db: None,  # noqa: ARG001
    isolation: str,
    statement: str,
) -> None:
    workspace, _, _ = _two_owners()
    ids = list(
        Membership.objects.filter(workspace=workspace)
        .order_by("joined_at")
        .values_list("id", flat=True)
    )
    updated = threading.Barrier(2)
    errors: list[BaseException] = []
    threads = [
        threading.Thread(
            target=_demote_and_commit, args=(statement, isolation, member, updated, errors)
        )
        for member in ids
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert not any(thread.is_alive() for thread in threads)
    owners = Membership.objects.filter(workspace=workspace, role=Role.OWNER).count()
    assert owners == 1
    assert len(errors) == 1
    # check_violation, serialization_failure or deadlock_detected, never silent success.
    assert _sqlstate(errors[0]) in {"23514", "40001", "40P01"}


LOCK_WORKSPACE = "SELECT 1 FROM workspaces_workspace WHERE id = %s FOR UPDATE"


def _blocked_query(pid: int) -> str:
    with connection.cursor() as cursor:
        cursor.execute("SELECT query FROM pg_stat_activity WHERE pid = %s", [pid])
        row = cursor.fetchone()
    assert row is not None
    return str(row[0])


def _delete_workspace(workspace: Workspace, *, commit: bool = True) -> Statements:
    """Delete like the service does: workspace row lock first, then the rows."""
    statements: Statements = [
        ("BEGIN", []),
        (LOCK_WORKSPACE, [workspace.pk]),
        ("DELETE FROM workspaces_membership WHERE workspace_id = %s", [workspace.pk]),
        ("DELETE FROM workspaces_workspace WHERE id = %s", [workspace.pk]),
    ]
    return [*statements, ("COMMIT", [])] if commit else statements


def test_deletion_waits_for_an_in_flight_checked_demotion(
    transactional_db: None,  # noqa: ARG001
) -> None:
    """A demotion whose owner check already ran is uncommitted while the workspace is deleted."""
    workspace, first, _ = _two_owners()
    demoter = _session()
    deleter = _Background(_delete_workspace(workspace))
    try:
        with demoter.cursor() as cursor:
            cursor.execute("BEGIN")
            cursor.execute(DEMOTE_USER, [workspace.pk, first.pk])
            # The check runs now and keeps the workspace row locked until commit.
            cursor.execute("SET CONSTRAINTS ALL IMMEDIATE")
            deleter_pid = deleter.start()
            _wait_until_blocked(deleter_pid)
            # The deleter waits on the workspace row lock taken by the owner check.
            assert _blocked_query(deleter_pid).startswith("SELECT 1 FROM workspaces_workspace")
            cursor.execute("COMMIT")
        deleter.join()
    finally:
        demoter.close()

    assert deleter.error is None
    assert not Workspace.objects.filter(pk=workspace.pk).exists()
    assert not Membership.objects.filter(workspace_id=workspace.pk).exists()


def test_demotion_waits_for_an_in_flight_deletion(
    transactional_db: None,  # noqa: ARG001
) -> None:
    """The workspace is deleted but not committed while a demotion of its owner starts."""
    workspace, first, _ = _two_owners()
    deleter = _session()
    demoter = _Background(
        [
            ("BEGIN", []),
            (DEMOTE_USER, [workspace.pk, first.pk]),
            ("SET CONSTRAINTS ALL IMMEDIATE", []),
            ("COMMIT", []),
        ]
    )
    try:
        with deleter.cursor() as cursor:
            for sql, params in _delete_workspace(workspace, commit=False):
                cursor.execute(sql, params)
            _wait_until_blocked(demoter.start())
            cursor.execute("COMMIT")
        demoter.join()
    finally:
        deleter.close()

    assert demoter.error is None
    assert not Workspace.objects.filter(pk=workspace.pk).exists()


def test_mixed_lock_order_deadlock_aborts_one_side_and_keeps_an_owner(
    transactional_db: None,  # noqa: ARG001
) -> None:
    """Unsupported direct writer (membership row first) against a service (workspace first).

    The direct writer demotes an owner; the service takes the workspace row and
    waits for that membership row; the writer's owner check then waits for the
    workspace row. PostgreSQL aborts one transaction with deadlock_detected (the
    service reports it as ``ResourceBusy``) and the other commits; the workspace
    keeps an owner either way.
    """
    workspace, first, _ = _two_owners()
    outcome: dict[str, BaseException | None] = {}
    service_pid: list[int] = []
    service_ready = threading.Event()

    def rename() -> None:
        try:
            service_pid.append(_pid(connection))
            service_ready.set()
            services.rename_workspace(workspace_id=workspace.pk, actor=first, name="Renamed")
            outcome["service"] = None
        except (DatabaseError, DomainPermissionDenied, ResourceBusy) as error:
            outcome["service"] = error
        finally:
            service_ready.set()
            connection.close()

    writer = _session()
    service = threading.Thread(target=rename)
    try:
        with writer.cursor() as cursor:
            cursor.execute("BEGIN")
            cursor.execute(DEMOTE_USER, [workspace.pk, first.pk])
            service.start()
            assert service_ready.wait(timeout=10)
            _wait_until_blocked(service_pid[0])
            try:
                cursor.execute("SET CONSTRAINTS ALL IMMEDIATE")
                cursor.execute("COMMIT")
                outcome["writer"] = None
            except DatabaseError as error:
                outcome["writer"] = error
                cursor.execute("ROLLBACK")
        service.join(timeout=30)
    finally:
        writer.close()

    assert not service.is_alive()
    assert set(outcome) == {"service", "writer"}
    failures = [error for error in outcome.values() if error is not None]
    assert len(failures) == 1
    assert _sqlstate(failures[0]) == "40P01"
    assert Membership.objects.filter(workspace=workspace, role=Role.OWNER).exists()
    renamed = Workspace.objects.get(pk=workspace.pk).name == "Renamed"
    demoted = Membership.objects.get(workspace=workspace, user=first).role == Role.VIEWER
    # Only the surviving transaction's change is visible.
    assert renamed != demoted


@pytest.mark.django_db
def test_owner_check_documents_the_lock_order() -> None:
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT obj_description('workspaces_check_has_owner()'::regprocedure, 'pg_proc')"
        )
        row = cursor.fetchone()

    assert row is not None
    assert "must lock the workspace row first" in row[0]
