"""REST operations re-check the caller's session inside their transaction.

Authentication reads the session before the view runs. A logout, password
reset or expiry that commits after authentication but before the operation
transaction must still refuse the request (401) and commit nothing: the
session is re-read under a share lock after the actor's locks.
"""

from __future__ import annotations

import threading
import uuid
from datetime import timedelta
from typing import TYPE_CHECKING, Any

import pytest
from django.utils import timezone
from rest_framework.test import APIClient

from apps.accounts.models import AuthSession, RevokeReason
from apps.accounts.sessions import create_session, end_session, revoke_user_sessions
from apps.maps.tests.concurrency import Worker, wait_for
from apps.operations import parsing
from apps.operations.models import Operation
from apps.operations.tests.helpers import create_node, new_id, next_client_seq, undo
from apps.operations.throttles import OperationThrottle

if TYPE_CHECKING:
    from collections.abc import Callable

    from apps.accounts.sessions import IssuedTokens
    from apps.operations.tests.conftest import OpsWorld

pytestmark = pytest.mark.django_db(transaction=True)

HOLD_SECONDS = 10


@pytest.fixture(autouse=True)
def _generous_throttle(monkeypatch: pytest.MonkeyPatch) -> None:
    rates = {**OperationThrottle.THROTTLE_RATES, "operations": "100000/1s"}
    monkeypatch.setattr(OperationThrottle, "THROTTLE_RATES", rates)


def _revocations(world: OpsWorld, issued: IssuedTokens) -> dict[str, Callable[[], object]]:
    return {
        "logout": lambda: end_session(issued.refresh),
        "password reset": lambda: revoke_user_sessions(world.editor, RevokeReason.PASSWORD_RESET),
        "expiry": lambda: AuthSession.objects.filter(pk=issued.session_id).update(
            expires_at=timezone.now() - timedelta(seconds=1)
        ),
    }


def _paused(monkeypatch: pytest.MonkeyPatch, name: str) -> tuple[threading.Event, threading.Event]:
    """Pause the view in ``parsing.<name>``: after authentication, before the transaction."""
    paused, resume = threading.Event(), threading.Event()
    original = getattr(parsing, name)

    def wrapper(data: object) -> object:
        paused.set()
        resume.wait(HOLD_SECONDS)
        return original(data)

    monkeypatch.setattr(parsing, name, wrapper)
    return paused, resume


def _request(world: OpsWorld, path: str) -> tuple[str, str, dict[str, Any]]:
    """Path suffix, parser and body of one REST mutation (with what it needs to apply)."""
    identity = {"client_id": str(uuid.uuid4()), "client_seq": next_client_seq()}
    if path == "submit":
        payload: dict[str, Any] = {
            "node_id": new_id(),
            "parent_id": str(world.root.pk),
            "after_id": None,
            "text": "late",
            "style": {},
        }
        return (
            "operations/",
            "parse_submission",
            identity | {"kind": "node.create", "payload": payload},
        )
    created = create_node(world.map, world.editor, world.root, "first")
    if path == "undo":
        return "undo/", "parse_undo_redo", identity | {"expected_target_seq": created["seq"]}
    undone = undo(world.map, world.editor, created["seq"])
    return "redo/", "parse_undo_redo", identity | {"expected_target_seq": undone["seq"]}


@pytest.mark.parametrize("revocation", ["logout", "password reset", "expiry"])
@pytest.mark.parametrize("path", ["submit", "undo", "redo"])
def test_a_request_authenticated_before_a_committed_revocation_commits_nothing(
    ops_world: OpsWorld, monkeypatch: pytest.MonkeyPatch, path: str, revocation: str
) -> None:
    world = ops_world
    suffix, parser, body = _request(world, path)
    issued = create_session(world.editor)
    before = Operation.objects.filter(map=world.map).count()
    paused, resume = _paused(monkeypatch, parser)

    def call() -> Any:  # noqa: ANN401
        return APIClient().post(
            f"/api/v1/maps/{world.map.pk}/{suffix}",
            body,
            format="json",
            HTTP_AUTHORIZATION=f"Bearer {issued.access}",
        )

    request = Worker(call).start()
    try:
        wait_for(paused)
        _revocations(world, issued)[revocation]()
    finally:
        resume.set()
        request.join()

    assert request.error is None
    assert request.result.status_code == 401, request.result.content
    assert request.result.json()["reason"] == "AUTHENTICATION_FAILED"
    assert Operation.objects.filter(map=world.map).count() == before
