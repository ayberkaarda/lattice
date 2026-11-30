"""Single-step ownership transfer (``POST /workspaces/{slug}/ownership-transfer/``).

The caller, an active owner, makes another member an owner and steps down to
editor (default) or viewer in one transaction. Races with real connections
are in ``test_transfer_races``.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import pytest
from drf_spectacular.generators import SchemaGenerator

from apps.accounts.models import User
from apps.accounts.tests.factories import UserFactory
from apps.realtime import revocation
from apps.realtime.groups import user_group
from apps.realtime.revocation import RevocationReason
from apps.workspaces import services
from apps.workspaces.models import Membership, Role, Workspace
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory
from apps.workspaces.tests.helpers import PROBLEM_KEYS, auth, db_state, transfer_url
from common.exceptions import (
    DomainNotFound,
    DomainPermissionDenied,
    DomainValidationError,
    Reason,
)

if TYPE_CHECKING:
    from pytest_django import DjangoCaptureOnCommitCallbacks
    from rest_framework.test import APIClient

    from apps.workspaces.tests.conftest import World

MEMBER_KEYS = {"user_id", "email", "display_name", "avatar_url", "role", "invited_by", "joined_at"}


def _roles(workspace: Workspace) -> dict[object, str]:
    return dict(Membership.objects.filter(workspace=workspace).values_list("user_id", "role"))


def _deactivate(user: User) -> None:
    User.objects.filter(pk=user.pk).update(is_active=False)


@pytest.fixture
def sent(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, RevocationReason]]:
    """Revocation events that reached the realtime layer (only ever after commit)."""
    events: list[tuple[str, RevocationReason]] = []
    monkeypatch.setattr(revocation, "_send", lambda group, reason: events.append((group, reason)))
    return events


@pytest.mark.django_db
class TestTransfer:
    @pytest.mark.parametrize(
        ("body", "own_role"),
        [({}, "editor"), ({"own_role": "editor"}, "editor"), ({"own_role": "viewer"}, "viewer")],
        ids=["default", "editor", "viewer"],
    )
    def test_owner_hands_over_and_steps_down(
        self, api_client: APIClient, world: World, body: dict[str, str], own_role: str
    ) -> None:
        response = api_client.post(
            transfer_url("acme"), {"user_id": str(world.editor.pk), **body}, **auth(world.owner)
        )

        assert response.status_code == 200, response.content
        data = response.json()
        assert set(data) == {"owner", "previous_owner"}
        assert set(data["owner"]) == MEMBER_KEYS
        assert data["owner"]["user_id"] == str(world.editor.pk)
        assert data["owner"]["email"] == world.editor.email
        assert data["owner"]["role"] == "owner"
        assert data["previous_owner"]["user_id"] == str(world.owner.pk)
        assert data["previous_owner"]["email"] == world.owner.email
        assert data["previous_owner"]["role"] == own_role
        assert response["Cache-Control"] == "no-store, private"
        roles = _roles(world.workspace)
        assert roles[world.editor.pk] == "owner"
        assert roles[world.owner.pk] == own_role
        assert roles[world.co_owner.pk] == "owner"

    def test_sole_owner_hands_over(self, api_client: APIClient, user: User) -> None:
        workspace = WorkspaceFactory.create(owner=user)
        viewer = MembershipFactory.create(workspace=workspace, role=Role.VIEWER).user

        response = api_client.post(
            transfer_url(workspace.slug),
            {"user_id": str(viewer.pk), "own_role": "viewer"},
            **auth(user),
        )

        assert response.status_code == 200
        assert _roles(workspace) == {viewer.pk: "owner", user.pk: "viewer"}

    def test_recipient_who_is_already_an_owner(self, api_client: APIClient, world: World) -> None:
        response = api_client.post(
            transfer_url("acme"), {"user_id": str(world.co_owner.pk)}, **auth(world.owner)
        )

        assert response.status_code == 200
        assert response.json()["owner"]["role"] == "owner"
        assert response.json()["previous_owner"]["role"] == "editor"
        roles = _roles(world.workspace)
        assert roles[world.co_owner.pk] == "owner"
        assert roles[world.owner.pk] == "editor"

    def test_previous_owner_can_no_longer_manage_members(
        self, api_client: APIClient, world: World
    ) -> None:
        credentials = auth(world.owner)
        first = api_client.post(
            transfer_url("acme"), {"user_id": str(world.editor.pk)}, **credentials
        )
        again = api_client.post(
            transfer_url("acme"), {"user_id": str(world.viewer.pk)}, **credentials
        )

        assert first.status_code == 200
        assert again.status_code == 403
        assert again.json()["reason"] == "FORBIDDEN"
        assert _roles(world.workspace)[world.viewer.pk] == "viewer"


@pytest.mark.django_db
class TestRefusals:
    def _refused(
        self,
        api_client: APIClient,
        actor: User,
        body: dict[str, Any] | None,
        slug: str = "acme",
    ) -> tuple[int, dict[str, Any]]:
        before = db_state()
        response = api_client.post(transfer_url(slug), body, **auth(actor))
        assert db_state() == before
        assert response["Content-Type"] == "application/problem+json"
        return response.status_code, response.json()

    def test_self_transfer(self, api_client: APIClient, world: World) -> None:
        status, problem = self._refused(api_client, world.owner, {"user_id": str(world.owner.pk)})

        assert status == 422
        assert problem["reason"] == "INVALID_PAYLOAD"
        assert set(problem["errors"]) == {"user_id"}

    @pytest.mark.parametrize("own_role", ["owner", "admin", "", None])
    def test_own_role_must_be_editor_or_viewer(
        self, api_client: APIClient, world: World, own_role: str | None
    ) -> None:
        status, problem = self._refused(
            api_client, world.owner, {"user_id": str(world.editor.pk), "own_role": own_role}
        )

        assert status == 422
        assert problem["reason"] == "INVALID_PAYLOAD"
        assert set(problem["errors"]) == {"own_role"}

    @pytest.mark.parametrize("body", [{}, {"user_id": "not-a-uuid"}, {"user_id": None}])
    def test_user_id_is_required_and_a_uuid(
        self, api_client: APIClient, world: World, body: dict[str, Any]
    ) -> None:
        status, problem = self._refused(api_client, world.owner, body)

        assert status == 422
        assert set(problem["errors"]) == {"user_id"}

    def test_recipient_must_be_a_member(self, api_client: APIClient, world: World) -> None:
        status, problem = self._refused(
            api_client, world.owner, {"user_id": str(world.outsider.pk)}
        )

        assert status == 404
        assert problem["reason"] == "NOT_FOUND"
        assert set(problem) == PROBLEM_KEYS

    def test_unknown_recipient(self, api_client: APIClient, world: World) -> None:
        status, _ = self._refused(api_client, world.owner, {"user_id": str(UserFactory.build().pk)})

        assert status == 404

    @pytest.mark.parametrize("slug", ["nope", "globex", "x" * 300])
    def test_unknown_or_foreign_workspace(
        self, api_client: APIClient, world: World, slug: str
    ) -> None:
        status, problem = self._refused(
            api_client, world.owner, {"user_id": str(world.editor.pk)}, slug=slug
        )

        assert status == 404
        assert problem["reason"] == "NOT_FOUND"

    def test_deleted_workspace(self, api_client: APIClient, world: World) -> None:
        services.delete_workspace(workspace_id=world.workspace.pk, actor=world.owner)

        response = api_client.post(
            transfer_url("acme"), {"user_id": str(world.editor.pk)}, **auth(world.co_owner)
        )

        assert response.status_code == 404
        assert response.json()["reason"] == "NOT_FOUND"

    def test_non_member_gets_404_before_validation(
        self, api_client: APIClient, world: World
    ) -> None:
        status, problem = self._refused(api_client, world.outsider, {"own_role": "king"})

        assert status == 404
        assert problem["reason"] == "NOT_FOUND"
        assert world.workspace.name not in str(problem)

    @pytest.mark.parametrize("role", ["editor", "viewer"])
    def test_non_owner_members_are_forbidden_before_validation(
        self, api_client: APIClient, world: World, role: str
    ) -> None:
        actor = world.actor(role)
        assert actor is not None

        valid, valid_problem = self._refused(api_client, actor, {"user_id": str(world.subject.pk)})
        invalid, _ = self._refused(api_client, actor, {"own_role": "king"})

        assert (valid, invalid) == (403, 403)
        assert valid_problem["reason"] == "FORBIDDEN"

    def test_anonymous(self, api_client: APIClient, world: World) -> None:
        response = api_client.post(transfer_url("acme"), {"user_id": str(world.editor.pk)})

        assert response.status_code == 401

    def test_inactive_recipient(self, api_client: APIClient, world: World) -> None:
        _deactivate(world.editor)

        status, problem = self._refused(api_client, world.owner, {"user_id": str(world.editor.pk)})

        assert status == 409
        assert problem["reason"] == "INACTIVE_USER"

    def test_inactive_owner_cannot_receive_ownership(
        self, api_client: APIClient, world: World
    ) -> None:
        _deactivate(world.co_owner)

        status, problem = self._refused(
            api_client, world.owner, {"user_id": str(world.co_owner.pk)}
        )

        assert status == 409
        assert problem["reason"] == "INACTIVE_USER"

    def test_get_is_not_allowed(self, api_client: APIClient, world: World) -> None:
        response = api_client.get(transfer_url("acme"), **auth(world.owner))

        assert response.status_code == 405


@pytest.mark.django_db
class TestInactiveCoOwners:
    """``has_other_active_owner`` counts only active owners; a transfer keeps one."""

    def test_transfer_when_the_only_other_owner_is_inactive(
        self, api_client: APIClient, world: World
    ) -> None:
        _deactivate(world.co_owner)
        assert not services.has_other_active_owner(world.workspace, world.owner.pk)

        response = api_client.post(
            transfer_url("acme"), {"user_id": str(world.editor.pk)}, **auth(world.owner)
        )

        assert response.status_code == 200
        assert services.has_other_active_owner(world.workspace, world.owner.pk)
        assert not services.has_other_active_owner(world.workspace, world.editor.pk)
        roles = _roles(world.workspace)
        assert roles[world.owner.pk] == "editor"
        assert roles[world.co_owner.pk] == "owner"

    def test_former_owner_cannot_demote_the_new_owner(
        self, api_client: APIClient, world: World
    ) -> None:
        """The recipient is now the only active owner, so the last-owner rule protects them."""
        _deactivate(world.co_owner)
        api_client.post(
            transfer_url("acme"), {"user_id": str(world.editor.pk)}, **auth(world.owner)
        )

        with pytest.raises(services.LastOwner):
            services.change_member_role(
                workspace_id=world.workspace.pk,
                actor=world.editor,
                user_id=world.editor.pk,
                role=Role.EDITOR,
            )


@pytest.mark.django_db
class TestService:
    def test_returns_both_memberships(self, world: World) -> None:
        result = services.transfer_ownership(
            workspace_id=world.workspace.pk,
            actor=world.owner,
            user_id=world.viewer.pk,
            own_role=Role.VIEWER,
        )

        assert (result.owner.user_id, result.owner.role) == (world.viewer.pk, Role.OWNER)
        assert (result.previous_owner.user_id, result.previous_owner.role) == (
            world.owner.pk,
            Role.VIEWER,
        )

    def test_refuses_owner_as_own_role(self, world: World) -> None:
        before = db_state()

        with pytest.raises(DomainValidationError):
            services.transfer_ownership(
                workspace_id=world.workspace.pk,
                actor=world.owner,
                user_id=world.editor.pk,
                own_role=Role.OWNER,
            )

        assert db_state() == before

    def test_rechecks_the_callers_role(self, world: World) -> None:
        with pytest.raises(DomainPermissionDenied):
            services.transfer_ownership(
                workspace_id=world.workspace.pk,
                actor=world.editor,
                user_id=world.viewer.pk,
                own_role=Role.EDITOR,
            )
        with pytest.raises(DomainNotFound):
            services.transfer_ownership(
                workspace_id=world.workspace.pk,
                actor=world.outsider,
                user_id=world.viewer.pk,
                own_role=Role.EDITOR,
            )

    def test_unknown_workspace(self, world: World) -> None:
        with pytest.raises(DomainNotFound):
            services.transfer_ownership(
                workspace_id=world.other.pk,
                actor=world.owner,
                user_id=world.editor.pk,
                own_role=Role.EDITOR,
            )


@pytest.mark.django_db
class TestRevocation:
    def test_both_users_are_told_after_commit(
        self,
        api_client: APIClient,
        world: World,
        sent: list[tuple[str, RevocationReason]],
        django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
    ) -> None:
        with django_capture_on_commit_callbacks(execute=False) as callbacks:
            response = api_client.post(
                transfer_url("acme"), {"user_id": str(world.editor.pk)}, **auth(world.owner)
            )
            assert sent == []
        for callback in callbacks:
            callback()

        assert response.status_code == 200
        assert sorted(sent) == sorted(
            [
                (user_group(world.owner.pk), RevocationReason.MEMBERSHIP_CHANGED),
                (user_group(world.editor.pk), RevocationReason.MEMBERSHIP_CHANGED),
            ]
        )

    def test_refusals_tell_nobody(
        self,
        api_client: APIClient,
        world: World,
        sent: list[tuple[str, RevocationReason]],
        django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
    ) -> None:
        _deactivate(world.editor)
        with django_capture_on_commit_callbacks(execute=True):
            inactive = api_client.post(
                transfer_url("acme"), {"user_id": str(world.editor.pk)}, **auth(world.owner)
            )
            itself = api_client.post(
                transfer_url("acme"), {"user_id": str(world.owner.pk)}, **auth(world.owner)
            )

        assert (inactive.status_code, itself.status_code) == (409, 422)
        assert sent == []


def test_transfer_is_not_throttled_like_the_other_member_writes() -> None:
    from apps.workspaces.views import MemberDetailView, OwnershipTransferView  # noqa: PLC0415

    assert OwnershipTransferView.throttle_classes == MemberDetailView.throttle_classes


def _ref(schema: dict[str, Any]) -> str:
    """The component name a schema points to, directly or through ``allOf``."""
    target = schema["allOf"][0] if "allOf" in schema else schema
    return str(target["$ref"]).rsplit("/", 1)[-1]


def test_openapi_operation() -> None:
    schema = SchemaGenerator().get_schema(request=None, public=True)  # type: ignore[no-untyped-call]

    operation = schema["paths"]["/api/v1/workspaces/{slug}/ownership-transfer/"]["post"]
    components = schema["components"]["schemas"]

    assert operation["operationId"] == "members_transfer_ownership"
    assert operation["tags"] == ["members"]
    assert set(operation["responses"]) == {
        "200",
        "400",
        "401",
        "403",
        "404",
        "409",
        "415",
        "422",
        "503",
    }
    request = components[_ref(operation["requestBody"]["content"]["application/json"]["schema"])]
    assert request["required"] == ["user_id"]
    assert request["properties"]["user_id"]["format"] == "uuid"
    own_role = request["properties"]["own_role"]
    assert own_role["default"] == "editor"
    assert components[_ref(own_role)]["enum"] == ["editor", "viewer"]
    ok = operation["responses"]["200"]["content"]["application/json"]["schema"]
    result = components[_ref(ok)]
    assert set(result["required"]) == {"owner", "previous_owner"}
    assert _ref(result["properties"]["owner"]) == "Member"
    assert _ref(result["properties"]["previous_owner"]) == "Member"
    assert Reason.INACTIVE_USER in components["Reason"]["enum"]
