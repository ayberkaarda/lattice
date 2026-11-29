"""Operations and session revocation serialize on committed rows; lost leases stay bounded.

Real concurrent transactions on separate connections: an operation waiting
behind a committed logout or password change is refused, and a revocation
that starts while an operation of the session is in flight waits for it.
"""

from __future__ import annotations

import threading
import uuid
from typing import TYPE_CHECKING, Any

import pytest
from django.db import transaction

from apps.accounts import sessions
from apps.accounts.models import RevokeReason
from apps.maps.tests.concurrency import Worker, wait_for, wait_until_blocked
from apps.operations import services
from apps.operations.models import Operation
from apps.operations.tests.helpers import new_id, submission
from apps.realtime import sockets, store
from common.exceptions import DomainAuthenticationFailed

if TYPE_CHECKING:
    from collections.abc import Callable

    from pytest_django.fixtures import Settings

    from apps.realtime.tests.conftest import RealtimeWorld

HOLD_SECONDS = 10


@pytest.fixture(autouse=True)
def _patient_locks(settings: Settings) -> None:
    settings.LATTICE_OPERATION_LOCK_TIMEOUT_MS = 15_000
    settings.LATTICE_OPERATION_STATEMENT_TIMEOUT_MS = 20_000


def _submit(world: RealtimeWorld, session_id: uuid.UUID) -> Callable[[], object]:
    def run() -> object:
        document: dict[str, Any] = {
            "node_id": new_id(),
            "parent_id": str(world.root.pk),
            "after_id": None,
            "text": "",
            "style": {},
        }
        return services.apply_operation(
            map_id=world.map.pk,
            actor=world.editor,
            submission=submission("node.create", document),
            session_id=session_id,
        )

    return run


def _held(target: Callable[[], object]) -> tuple[Worker, threading.Event]:
    held, release = threading.Event(), threading.Event()

    def run() -> None:
        with transaction.atomic():
            target()
            held.set()
            release.wait(HOLD_SECONDS)

    worker = Worker(run).start()
    wait_for(held)
    return worker, release


def _revocations(issued: sessions.IssuedTokens, world: RealtimeWorld) -> dict[str, Any]:
    return {
        "logout": lambda: sessions.end_session(issued.refresh),
        "password change": lambda: sessions.revoke_user_sessions(
            world.editor, RevokeReason.PASSWORD_CHANGE
        ),
    }


@pytest.mark.parametrize("revocation", ["logout", "password change"])
def test_an_operation_waiting_behind_a_session_revocation_is_refused(
    world: RealtimeWorld, revocation: str
) -> None:
    issued = sessions.create_session(world.editor)
    holder, release = _held(_revocations(issued, world)[revocation])

    submitter = Worker(_submit(world, issued.session_id)).start()
    wait_until_blocked(submitter.pid or 0)
    release.set()
    holder.join()
    submitter.join()

    assert holder.error is None
    assert isinstance(submitter.error, DomainAuthenticationFailed), submitter.error
    assert not Operation.objects.filter(actor=world.editor).exists()


@pytest.mark.parametrize("revocation", ["logout", "password change"])
def test_a_session_revocation_waits_for_an_operation_in_flight(
    world: RealtimeWorld, revocation: str
) -> None:
    issued = sessions.create_session(world.editor)
    holder, release = _held(_submit(world, issued.session_id))

    revoker = Worker(_revocations(issued, world)[revocation]).start()
    wait_until_blocked(revoker.pid or 0)
    release.set()
    holder.join()
    revoker.join()

    assert (holder.error, revoker.error) == (None, None)
    assert Operation.objects.filter(actor=world.editor).count() == 1


def test_an_operation_without_a_session_is_unchanged(world: RealtimeWorld) -> None:
    document: dict[str, Any] = {
        "node_id": new_id(),
        "parent_id": str(world.root.pk),
        "after_id": None,
        "text": "",
        "style": {},
    }

    result = services.apply_operation(
        map_id=world.map.pk, actor=world.editor, submission=submission("node.create", document)
    )

    assert result.created


def test_refresh_reacquires_a_lost_lease_only_within_capacity(settings: Settings) -> None:
    settings.LATTICE_REALTIME = {**settings.LATTICE_REALTIME, "MAX_SOCKETS_PER_USER": 1}
    user_id = uuid.uuid4()

    assert sockets.refresh(user_id, "lost") is True  # free capacity: re-acquired
    store.client().delete(sockets.sockets_key(user_id))
    assert sockets.acquire(user_id, "newcomer") is True
    assert sockets.refresh(user_id, "lost") is False
    assert sockets.refresh(user_id, "newcomer") is True
