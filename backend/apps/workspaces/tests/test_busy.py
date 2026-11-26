"""Workspace endpoints that wait for locks give up with the documented 503."""

from __future__ import annotations

import threading
from typing import TYPE_CHECKING, Any

import pytest
from django.db import connection, transaction

from apps.accounts.tests.factories import UserFactory
from apps.maps.tests.concurrency import Worker, wait_for
from apps.workspaces.models import Membership, Role, Workspace
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory
from apps.workspaces.tests.helpers import PROBLEM_KEYS, auth, member_url, workspace_url

if TYPE_CHECKING:
    import uuid
    from collections.abc import Callable

    from pytest_django.fixtures import Settings
    from rest_framework.test import APIClient

pytestmark = pytest.mark.django_db(transaction=True)


def _hold_workspace(workspace_id: uuid.UUID) -> tuple[Worker, threading.Event]:
    held, release = threading.Event(), threading.Event()

    def run() -> None:
        with transaction.atomic(), connection.cursor() as cursor:
            cursor.execute(
                "SELECT 1 FROM workspaces_workspace WHERE id = %s FOR UPDATE", [workspace_id]
            )
            held.set()
            release.wait(5)

    worker = Worker(run).start()
    wait_for(held)
    return worker, release


@pytest.mark.parametrize("endpoint", ["delete workspace", "change role", "remove member"])
def test_locked_workspace_endpoints_return_busy(
    api_client: APIClient, settings: Settings, endpoint: str
) -> None:
    settings.LATTICE_OPERATION_LOCK_TIMEOUT_MS = 200
    owner = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)
    subject = MembershipFactory.create(workspace=workspace, role=Role.VIEWER).user
    slug = str(workspace.slug)
    credentials = auth(owner)
    calls: dict[str, Callable[[], Any]] = {
        "delete workspace": lambda: api_client.delete(workspace_url(slug), **credentials),
        "change role": lambda: api_client.patch(
            member_url(slug, subject.pk), {"role": "editor"}, **credentials
        ),
        "remove member": lambda: api_client.delete(member_url(slug, subject.pk), **credentials),
    }
    holder, release = _hold_workspace(workspace.pk)

    response = calls[endpoint]()
    release.set()
    holder.join()

    assert response.status_code == 503, response.content
    assert response["Content-Type"] == "application/problem+json"
    assert set(response.json()) == PROBLEM_KEYS
    assert response.json()["reason"] == "SERVICE_UNAVAILABLE"
    assert Workspace.objects.filter(pk=workspace.pk).exists()
    assert Membership.objects.get(workspace=workspace, user=subject).role == Role.VIEWER
