"""Workspace writes wait for row locks only for a bounded time, then fail with a retryable 503.

Deletion, role change and removal are covered in ``test_busy``; this module
covers creation, rename, invitations and acceptance.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from apps.accounts.tests.factories import UserFactory
from apps.maps.tests.concurrency import assert_bounded, hold_row
from apps.workspaces import services
from apps.workspaces.models import Role
from apps.workspaces.tests.factories import InvitationFactory, WorkspaceFactory
from apps.workspaces.tests.helpers import auth, workspace_url
from apps.workspaces.tokens import issue_invitation_token

if TYPE_CHECKING:
    from collections.abc import Callable

    from pytest_django.fixtures import Settings
    from rest_framework.test import APIClient

    from apps.accounts.models import User
    from apps.workspaces.models import Workspace

pytestmark = pytest.mark.django_db(transaction=True)

LOCK_TIMEOUT_MS = 200


@pytest.fixture(autouse=True)
def _short_lock_timeout(settings: Settings) -> None:
    settings.LATTICE_OPERATION_LOCK_TIMEOUT_MS = LOCK_TIMEOUT_MS


def _workspace_calls(owner: User, workspace: Workspace) -> dict[str, Callable[[], object]]:
    invitee = UserFactory.create()
    pending = InvitationFactory.create(workspace=workspace, email=invitee.email)
    issued = issue_invitation_token(pending.pk)
    assert issued is not None
    token = issued[1]
    revocable = InvitationFactory.create(workspace=workspace)
    return {
        "rename": lambda: services.rename_workspace(
            workspace_id=workspace.pk, actor=owner, name="Renamed"
        ),
        "invite": lambda: services.invite(
            workspace_id=workspace.pk, actor=owner, email="new@example.com", role=Role.EDITOR
        ),
        "revoke invitation": lambda: services.revoke_invitation(
            workspace_id=workspace.pk, actor=owner, invitation_id=revocable.pk
        ),
        "accept invitation": lambda: services.accept_invitation(user=invitee, token=token),
    }


@pytest.mark.parametrize("name", ["rename", "invite", "revoke invitation", "accept invitation"])
def test_workspace_writes_give_up_on_a_held_workspace_row(name: str) -> None:
    owner = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)
    call = _workspace_calls(owner, workspace)[name]

    assert_bounded(call, "workspaces_workspace", workspace.pk)


def test_creating_a_workspace_gives_up_on_a_held_creator_row() -> None:
    creator = UserFactory.create()

    assert_bounded(
        lambda: services.create_workspace(creator=creator, name="Team"), "accounts_user", creator.pk
    )


def test_issuing_an_invitation_token_gives_up_on_a_held_invitation_row() -> None:
    invitation = InvitationFactory.create()

    assert_bounded(
        lambda: issue_invitation_token(invitation.pk), "workspaces_invitation", invitation.pk
    )


def test_a_busy_rename_answers_503(api_client: APIClient) -> None:
    owner = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)
    credentials = auth(owner)
    holder, release = hold_row("workspaces_workspace", workspace.pk)
    try:
        response = api_client.patch(workspace_url(workspace.slug), {"name": "X"}, **credentials)
    finally:
        release.set()
        holder.join()

    assert response.status_code == 503, response.content
    assert response.json()["reason"] == "SERVICE_UNAVAILABLE"
