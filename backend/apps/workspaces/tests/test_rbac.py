"""Role/action matrix: every role x endpoint x method gets an exact status.

Denied requests must leave the database unchanged and return a bare Problem
Details document that reveals nothing about the workspace.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import pytest
from django.core import mail

from apps.accounts.models import User
from apps.workspaces import services
from apps.workspaces.models import Role
from apps.workspaces.tests.helpers import (
    PROBLEM_KEYS,
    WORKSPACES,
    auth,
    db_state,
    invitation_url,
    invitations_url,
    member_url,
    members_url,
    transfer_url,
    workspace_url,
)
from common.exceptions import DomainNotFound

if TYPE_CHECKING:
    from collections.abc import Callable

    from pytest_django import DjangoCaptureOnCommitCallbacks
    from rest_framework.test import APIClient

    from apps.workspaces.tests.conftest import World

ROLES = ("owner", "editor", "viewer", "non_member", "anonymous")


@dataclass(frozen=True)
class Case:
    """One endpoint and method with the expected status per role.

    ``url`` and string values of ``body`` may contain ``{subject}`` (another
    member), ``{self}`` (the actor) and ``{invitation}`` (a pending invitation
    of the workspace).
    """

    name: str
    method: str
    url: str
    expected: dict[str, int]
    body: dict[str, Any] | None = None

    def resolve(self, world: World, role: str) -> str:
        """Fill the URL template for ``role``."""
        return self._fill(self.url, world, role)

    def resolve_body(self, world: World, role: str) -> dict[str, Any] | None:
        """Fill the body templates for ``role``."""
        if self.body is None:
            return None
        return {
            key: self._fill(value, world, role) if isinstance(value, str) else value
            for key, value in self.body.items()
        }

    @staticmethod
    def _fill(template: str, world: World, role: str) -> str:
        actor = world.actor(role) or world.subject
        return template.format(
            subject=world.subject.pk, self=actor.pk, invitation=world.invitation.pk
        )


def _same(status: int) -> dict[str, int]:
    return dict.fromkeys(("owner", "editor", "viewer", "non_member"), status) | {"anonymous": 401}


def _members_only(status: int) -> dict[str, int]:
    return {"owner": status, "editor": status, "viewer": status, "non_member": 404} | {
        "anonymous": 401
    }


def _owner_only(status: int) -> dict[str, int]:
    return {"owner": status, "editor": 403, "viewer": 403, "non_member": 404, "anonymous": 401}


ACME = workspace_url("acme")
CASES = [
    Case("list workspaces", "get", WORKSPACES, _same(200)),
    Case("create workspace", "post", WORKSPACES, _same(201), {"name": "New"}),
    Case("put workspace", "put", ACME, _same(405), {"name": "X"}),
    Case("read workspace", "get", ACME, _members_only(200)),
    Case("rename workspace", "patch", ACME, _owner_only(200), {"name": "Renamed"}),
    Case("delete workspace", "delete", ACME, _owner_only(204)),
    Case("list members", "get", members_url("acme"), _members_only(200)),
    Case("change role", "patch", ACME + "members/{subject}/", _owner_only(200), {"role": "editor"}),
    Case("remove member", "delete", ACME + "members/{subject}/", _owner_only(204)),
    Case("leave workspace", "delete", ACME + "members/{self}/", _members_only(204)),
    Case(
        "transfer ownership",
        "post",
        ACME + "ownership-transfer/",
        _owner_only(200),
        {"user_id": "{subject}"},
    ),
    Case("list invitations", "get", invitations_url("acme"), _owner_only(200)),
    Case(
        "invite",
        "post",
        invitations_url("acme"),
        _owner_only(201),
        {"email": "new@example.com", "role": "viewer"},
    ),
    Case("revoke invitation", "delete", ACME + "invitations/{invitation}/", _owner_only(204)),
]


@pytest.mark.parametrize("role", ROLES)
@pytest.mark.parametrize("case", CASES, ids=lambda case: case.name)
def test_role_action_matrix(
    api_client: APIClient,
    world: World,
    case: Case,
    role: str,
    django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
) -> None:
    actor = world.actor(role)
    credentials = auth(actor) if actor is not None else {}
    before = db_state()

    with django_capture_on_commit_callbacks(execute=True):
        response = getattr(api_client, case.method)(
            case.resolve(world, role), case.resolve_body(world, role), **credentials
        )

    expected = case.expected[role]
    assert response.status_code == expected, response.content
    if expected >= 400:
        assert db_state() == before
        body = response.json()
        assert set(body) == PROBLEM_KEYS
        assert response["Content-Type"] == "application/problem+json"
        text = response.content.decode()
        for secret in (
            world.workspace.name,
            world.owner.email,
            world.subject.email,
            str(world.workspace.pk),
            world.invitation.email,
        ):
            assert secret not in text
        assert mail.outbox == []
    else:
        assert response["Cache-Control"] == "no-store, private"
        if case.method != "get":
            assert db_state() != before


INVALID_BODIES = [
    ("patch", workspace_url("acme"), {"name": ""}),
    ("patch", member_url("acme", "not-a-uuid"), {"role": "king"}),
    ("post", invitations_url("acme"), {"email": "bad", "role": "owner"}),
    ("post", transfer_url("acme"), {"user_id": "bad", "own_role": "owner"}),
]


@pytest.mark.parametrize("role", ["editor", "viewer"])
@pytest.mark.parametrize("request_args", INVALID_BODIES)
def test_role_is_checked_before_the_body_is_validated(
    api_client: APIClient, world: World, role: str, request_args: tuple[str, str, dict[str, Any]]
) -> None:
    actor = world.actor(role)
    assert actor is not None
    method, url, body = request_args

    response = getattr(api_client, method)(url, body, **auth(actor))

    assert response.status_code == 403
    assert response.json()["reason"] == "FORBIDDEN"


@pytest.mark.parametrize(
    ("method", "url", "body"),
    [
        ("patch", workspace_url("acme"), {"name": ""}),
        ("patch", member_url("acme", "not-a-uuid"), {"role": "king"}),
        ("post", invitations_url("acme"), {"email": "bad", "role": "owner"}),
        ("post", transfer_url("acme"), {"user_id": "bad", "own_role": "owner"}),
        ("delete", invitation_url("acme", "not-a-uuid"), None),
    ],
)
def test_non_member_gets_404_before_validation(
    api_client: APIClient, world: World, method: str, url: str, body: dict[str, Any] | None
) -> None:
    response = getattr(api_client, method)(url, body, **auth(world.outsider))

    assert response.status_code == 404
    assert response.json()["reason"] == "NOT_FOUND"


def test_unverified_user_cannot_create_a_workspace(api_client: APIClient, world: World) -> None:
    world.outsider.is_email_verified = False
    world.outsider.save(update_fields=["is_email_verified"])
    before = db_state()

    response = api_client.post(WORKSPACES, {"name": "Nope"}, **auth(world.outsider))

    assert response.status_code == 403
    assert response.json()["reason"] == "EMAIL_NOT_VERIFIED"
    assert db_state() == before


def test_unverified_member_can_still_read(api_client: APIClient, world: World) -> None:
    world.viewer.is_email_verified = False
    world.viewer.save(update_fields=["is_email_verified"])

    assert api_client.get(workspace_url("acme"), **auth(world.viewer)).status_code == 200


def _deactivated_actor_calls(world: World) -> dict[str, Callable[[], object]]:
    """Every service that checks its actor with ``_locked_role``, called by ``world.owner``."""
    workspace_id, actor = world.workspace.pk, world.owner
    return {
        "rename": lambda: services.rename_workspace(
            workspace_id=workspace_id, actor=actor, name="Renamed"
        ),
        "delete": lambda: services.delete_workspace(workspace_id=workspace_id, actor=actor),
        "change role": lambda: services.change_member_role(
            workspace_id=workspace_id, actor=actor, user_id=world.subject.pk, role=Role.EDITOR
        ),
        "remove": lambda: services.remove_member(
            workspace_id=workspace_id, actor=actor, user_id=world.subject.pk
        ),
        "leave": lambda: services.remove_member(
            workspace_id=workspace_id, actor=actor, user_id=actor.pk
        ),
        "transfer": lambda: services.transfer_ownership(
            workspace_id=workspace_id, actor=actor, user_id=world.editor.pk, own_role=Role.EDITOR
        ),
        "invite": lambda: services.invite(
            workspace_id=workspace_id, actor=actor, email="new@example.com", role=Role.VIEWER
        ),
        "revoke": lambda: services.revoke_invitation(
            workspace_id=workspace_id, actor=actor, invitation_id=world.invitation.pk
        ),
    }


@pytest.mark.parametrize(
    "action",
    ["rename", "delete", "change role", "remove", "leave", "transfer", "invite", "revoke"],
)
def test_services_treat_a_deactivated_actor_as_a_non_member(world: World, action: str) -> None:
    """The role check under the workspace lock also re-checks ``is_active``.

    Authentication refuses deactivated accounts, but a request authenticated
    just before its user was deactivated still reaches the service; the lock
    makes the check final (deactivation takes the same workspace lock).
    """
    User.objects.filter(pk=world.owner.pk).update(is_active=False)
    world.owner.refresh_from_db()
    before = db_state()

    with pytest.raises(DomainNotFound):
        _deactivated_actor_calls(world)[action]()

    assert db_state() == before
