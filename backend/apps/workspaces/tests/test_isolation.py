"""Tenant isolation: nothing of another workspace is visible or reachable."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from django.core import mail

from apps.accounts.tests.factories import UserFactory
from apps.workspaces import services
from apps.workspaces.models import Invitation, Membership, Role, Workspace
from apps.workspaces.tests.helpers import (
    WORKSPACES,
    auth,
    db_state,
    invitation_url,
    invitations_url,
    member_url,
    members_url,
    workspace_url,
)
from apps.workspaces.tokens import issue_invitation_token

if TYPE_CHECKING:
    from rest_framework.test import APIClient

    from apps.workspaces.tests.conftest import World


@pytest.mark.django_db
def test_lists_contain_only_the_callers_tenants(api_client: APIClient, world: World) -> None:
    mine = api_client.get(WORKSPACES, **auth(world.owner)).json()["results"]
    theirs = api_client.get(WORKSPACES, **auth(world.outsider)).json()["results"]
    members = api_client.get(members_url("acme"), **auth(world.owner)).json()["results"]
    invitations = api_client.get(invitations_url("acme"), **auth(world.owner)).json()["results"]

    assert [(w["slug"], w["role"]) for w in mine] == [("acme", "owner")]
    assert [(w["slug"], w["role"]) for w in theirs] == [("globex", "owner")]
    assert str(world.outsider.pk) not in {m["user_id"] for m in members}
    assert [i["email"] for i in invitations] == ["pending@example.com"]


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("method", "url", "body"),
    [
        ("get", workspace_url("globex"), None),
        ("patch", workspace_url("globex"), {"name": "Pwned"}),
        ("delete", workspace_url("globex"), None),
        ("get", members_url("globex"), None),
        ("get", invitations_url("globex"), None),
        ("post", invitations_url("globex"), {"email": "spy@example.com", "role": "editor"}),
        # Another tenant's ids through my own workspace's URLs.
        ("patch", "OUTSIDER_IN_ACME", {"role": "viewer"}),
        ("delete", "OUTSIDER_IN_ACME", None),
        ("delete", "OTHER_INVITATION_IN_ACME", None),
        # And through theirs.
        ("delete", "OTHER_INVITATION_IN_GLOBEX", None),
    ],
)
def test_owner_cannot_reach_another_tenant(
    api_client: APIClient, world: World, method: str, url: str, body: dict[str, str] | None
) -> None:
    url = {
        "OUTSIDER_IN_ACME": member_url("acme", world.outsider.pk),
        "OTHER_INVITATION_IN_ACME": invitation_url("acme", world.other_invitation.pk),
        "OTHER_INVITATION_IN_GLOBEX": invitation_url("globex", world.other_invitation.pk),
    }.get(url, url)
    before = db_state()

    response = getattr(api_client, method)(url, body, **auth(world.owner))

    assert response.status_code == 404
    assert db_state() == before
    assert "Globex Hidden" not in response.content.decode()
    assert mail.outbox == []


@pytest.mark.django_db
def test_invitation_token_joins_only_its_own_workspace(api_client: APIClient, world: World) -> None:
    issued = issue_invitation_token(world.other_invitation.pk)
    assert issued is not None
    invitee = UserFactory.create(email="elsewhere@example.com")

    response = api_client.post("/api/v1/invitations/accept/", {"token": issued[1]}, **auth(invitee))

    assert response.status_code == 201
    assert response.json()["slug"] == "globex"
    assert list(
        Membership.objects.filter(user=invitee).values_list("workspace__slug", flat=True)
    ) == ["globex"]


def test_committed_lifecycle_passes_the_deferred_owner_check(transactional_db: None) -> None:  # noqa: ARG001
    """Create, invite, accept, leave and delete with real commits."""
    owner = UserFactory.create()
    invitee = UserFactory.create()
    workspace = services.create_workspace(creator=owner, name="Committed")
    invitation = services.invite(
        workspace_id=workspace.pk, actor=owner, email=invitee.email, role=Role.EDITOR
    )
    issued = issue_invitation_token(invitation.pk)
    assert issued is not None
    services.accept_invitation(user=invitee, token=issued[1])
    services.change_member_role(
        workspace_id=workspace.pk, actor=owner, user_id=invitee.pk, role=Role.OWNER
    )
    services.remove_member(workspace_id=workspace.pk, actor=owner, user_id=owner.pk)
    services.delete_workspace(workspace_id=workspace.pk, actor=invitee)

    assert not Workspace.objects.exists()
    assert not Membership.objects.exists()
    assert not Invitation.objects.exists()
