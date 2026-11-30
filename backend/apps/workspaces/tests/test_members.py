from __future__ import annotations

import threading
import time
from typing import TYPE_CHECKING, Any

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from apps.accounts.models import User
from apps.accounts.tests.factories import UserFactory
from apps.workspaces import services
from apps.workspaces.models import Membership, Role
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory
from apps.workspaces.tests.helpers import auth, member_url, members_url
from common.exceptions import DomainNotFound, DomainPermissionDenied

if TYPE_CHECKING:
    from collections.abc import Callable

    from rest_framework.response import _MonkeyPatchedResponse as TestResponse

    from apps.workspaces.models import Workspace
    from apps.workspaces.tests.conftest import World


def _roles(workspace: Workspace) -> dict[object, str]:
    return dict(Membership.objects.filter(workspace=workspace).values_list("user_id", "role"))


@pytest.mark.django_db
class TestMemberApi:
    def test_list_shows_members_without_secrets(self, api_client: APIClient, world: World) -> None:
        response = api_client.get(members_url("acme"), **auth(world.viewer))

        assert response.status_code == 200
        results = response.json()["results"]
        assert len(results) == 5
        assert set(results[0]) == {
            "user_id",
            "email",
            "display_name",
            "avatar_url",
            "role",
            "invited_by",
            "joined_at",
        }
        assert results[0]["user_id"] == str(world.owner.pk)
        assert world.outsider.email not in response.content.decode()

    def test_list_ordering(self, api_client: APIClient, world: World) -> None:
        credentials = auth(world.owner)
        ascending = api_client.get(members_url("acme"), **credentials).json()["results"]
        descending = api_client.get(
            members_url("acme"), {"ordering": "-joined_at"}, **credentials
        ).json()["results"]

        assert [m["user_id"] for m in descending] == [m["user_id"] for m in reversed(ascending)]
        assert (
            api_client.get(members_url("acme"), {"ordering": "email"}, **credentials).status_code
            == 422
        )

    def test_list_query_count_is_constant(self, api_client: APIClient, user: User) -> None:
        workspace = WorkspaceFactory.create(owner=user)
        credentials = auth(user)
        with CaptureQueriesContext(connection) as one:
            api_client.get(members_url(workspace.slug), **credentials)
        MembershipFactory.create_batch(8, workspace=workspace, role=Role.VIEWER)
        with CaptureQueriesContext(connection) as many:
            response = api_client.get(members_url(workspace.slug), **credentials)

        assert len(response.json()["results"]) == 9
        # Session check, membership check, one page.
        assert len(one) == len(many) == 3

    def test_owner_changes_a_role(self, api_client: APIClient, world: World) -> None:
        response = api_client.patch(
            member_url("acme", world.viewer.pk),
            {"role": "editor", "user_id": str(world.outsider.pk), "joined_at": "2000-01-01"},
            **auth(world.owner),
        )

        assert response.status_code == 200
        assert response.json()["role"] == "editor"
        assert response.json()["user_id"] == str(world.viewer.pk)
        assert _roles(world.workspace)[world.viewer.pk] == "editor"

    def test_patch_without_role_returns_the_member(
        self, api_client: APIClient, world: World
    ) -> None:
        response = api_client.patch(
            member_url("acme", world.viewer.pk), {"email": "x@example.com"}, **auth(world.owner)
        )

        assert response.status_code == 200
        assert response.json()["role"] == "viewer"
        assert response.json()["email"] == world.viewer.email

    def test_promote_to_owner_and_same_role_is_a_no_op(
        self, api_client: APIClient, world: World
    ) -> None:
        credentials = auth(world.owner)
        promoted = api_client.patch(
            member_url("acme", world.editor.pk), {"role": "owner"}, **credentials
        )
        again = api_client.patch(
            member_url("acme", world.editor.pk), {"role": "owner"}, **credentials
        )

        assert promoted.status_code == again.status_code == 200
        assert _roles(world.workspace)[world.editor.pk] == "owner"

    @pytest.mark.parametrize("role", ["king", "", None])
    def test_invalid_role_is_rejected(
        self, api_client: APIClient, world: World, role: str | None
    ) -> None:
        response = api_client.patch(
            member_url("acme", world.viewer.pk), {"role": role}, **auth(world.owner)
        )

        assert response.status_code == 422
        assert "role" in response.json()["errors"]

    @pytest.mark.parametrize("target", ["not-a-uuid", "00000000-0000-7000-8000-000000000000"])
    def test_unknown_target_is_not_found(
        self, api_client: APIClient, world: World, target: str
    ) -> None:
        credentials = auth(world.owner)
        patch = api_client.patch(member_url("acme", target), {"role": "viewer"}, **credentials)
        empty_patch = api_client.patch(member_url("acme", target), {}, **credentials)
        delete = api_client.delete(member_url("acme", target), **credentials)

        assert patch.status_code == empty_patch.status_code == delete.status_code == 404

    def test_members_of_another_workspace_are_not_found(
        self, api_client: APIClient, world: World
    ) -> None:
        credentials = auth(world.owner)
        patch = api_client.patch(
            member_url("acme", world.outsider.pk), {"role": "viewer"}, **credentials
        )
        delete = api_client.delete(member_url("acme", world.outsider.pk), **credentials)

        assert patch.status_code == delete.status_code == 404
        assert _roles(world.other) == {world.outsider.pk: "owner"}

    def test_owner_removes_a_member(self, api_client: APIClient, world: World) -> None:
        response = api_client.delete(member_url("acme", world.editor.pk), **auth(world.owner))

        assert response.status_code == 204
        assert world.editor.pk not in _roles(world.workspace)
        assert api_client.get(members_url("acme"), **auth(world.editor)).status_code == 404

    def test_owner_removes_another_owner(self, api_client: APIClient, world: World) -> None:
        response = api_client.delete(member_url("acme", world.co_owner.pk), **auth(world.owner))

        assert response.status_code == 204
        assert world.co_owner.pk not in _roles(world.workspace)

    @pytest.mark.parametrize("role", ["editor", "viewer"])
    def test_member_leaves(self, api_client: APIClient, world: World, role: str) -> None:
        actor = world.actor(role)
        assert actor is not None

        response = api_client.delete(member_url("acme", actor.pk), **auth(actor))

        assert response.status_code == 204
        assert actor.pk not in _roles(world.workspace)


@pytest.mark.django_db
class TestLastOwner:
    def test_last_owner_cannot_be_demoted(self, api_client: APIClient, user: User) -> None:
        workspace = WorkspaceFactory.create(owner=user)

        response = api_client.patch(
            member_url(workspace.slug, user.pk), {"role": "editor"}, **auth(user)
        )

        assert response.status_code == 409
        assert response.json()["reason"] == "LAST_OWNER"
        assert _roles(workspace) == {user.pk: "owner"}

    def test_last_owner_cannot_leave(self, api_client: APIClient, user: User) -> None:
        workspace = WorkspaceFactory.create(owner=user)
        MembershipFactory.create(workspace=workspace, role=Role.EDITOR)

        response = api_client.delete(member_url(workspace.slug, user.pk), **auth(user))

        assert response.status_code == 409
        assert response.json()["reason"] == "LAST_OWNER"
        assert _roles(workspace)[user.pk] == "owner"

    def test_owner_may_demote_self_when_another_owner_exists(
        self, api_client: APIClient, world: World
    ) -> None:
        credentials = auth(world.owner)
        demoted = api_client.patch(
            member_url("acme", world.owner.pk), {"role": "viewer"}, **credentials
        )
        # Now a viewer: managing members is forbidden.
        forbidden = api_client.patch(
            member_url("acme", world.co_owner.pk), {"role": "viewer"}, **credentials
        )

        assert demoted.status_code == 200
        assert forbidden.status_code == 403
        assert _roles(world.workspace)[world.co_owner.pk] == "owner"

    def test_owner_cannot_leave_when_the_only_other_owner_is_inactive(
        self, api_client: APIClient, world: World
    ) -> None:
        User.objects.filter(pk=world.co_owner.pk).update(is_active=False)

        response = api_client.delete(member_url("acme", world.owner.pk), **auth(world.owner))

        assert response.status_code == 409
        assert response.json()["reason"] == "LAST_OWNER"
        assert _roles(world.workspace)[world.owner.pk] == "owner"

    def test_owner_cannot_be_demoted_when_the_only_other_owner_is_inactive(
        self, api_client: APIClient, world: World
    ) -> None:
        User.objects.filter(pk=world.co_owner.pk).update(is_active=False)

        response = api_client.patch(
            member_url("acme", world.owner.pk), {"role": "editor"}, **auth(world.owner)
        )

        assert response.status_code == 409
        assert response.json()["reason"] == "LAST_OWNER"
        assert _roles(world.workspace)[world.owner.pk] == "owner"

    def test_active_owner_removes_an_inactive_owner(
        self, api_client: APIClient, world: World
    ) -> None:
        User.objects.filter(pk=world.co_owner.pk).update(is_active=False)

        response = api_client.delete(member_url("acme", world.co_owner.pk), **auth(world.owner))

        assert response.status_code == 204
        assert world.co_owner.pk not in _roles(world.workspace)

    def test_active_owner_demotes_an_inactive_owner(
        self, api_client: APIClient, world: World
    ) -> None:
        User.objects.filter(pk=world.co_owner.pk).update(is_active=False)

        response = api_client.patch(
            member_url("acme", world.co_owner.pk), {"role": "viewer"}, **auth(world.owner)
        )

        assert response.status_code == 200
        assert _roles(world.workspace)[world.co_owner.pk] == "viewer"

    def test_services_refuse_non_owners_and_strangers(self, world: World) -> None:
        with pytest.raises(DomainPermissionDenied):
            services.change_member_role(
                workspace_id=world.workspace.pk,
                actor=world.editor,
                user_id=world.viewer.pk,
                role=Role.EDITOR,
            )
        with pytest.raises(DomainPermissionDenied):
            services.remove_member(
                workspace_id=world.workspace.pk, actor=world.viewer, user_id=world.editor.pk
            )
        with pytest.raises(DomainNotFound):
            services.remove_member(
                workspace_id=world.workspace.pk, actor=world.outsider, user_id=world.outsider.pk
            )


def _race(
    calls: list[Callable[[APIClient], TestResponse]], monkeypatch: pytest.MonkeyPatch
) -> list[int]:
    """Run the calls in parallel threads, holding each workspace lock a little longer.

    The delay after taking the lock widens the race window: without the lock,
    both transactions would read two owners and both changes would commit.
    """
    lock_workspace = services._lock_workspace  # noqa: SLF001

    def slow_lock(workspace_id: Any) -> Any:  # noqa: ANN401
        workspace = lock_workspace(workspace_id)
        time.sleep(0.2)
        return workspace

    monkeypatch.setattr(services, "_lock_workspace", slow_lock)
    barrier = threading.Barrier(len(calls))
    statuses: list[int] = []
    guard = threading.Lock()

    def run(call: Callable[[APIClient], TestResponse]) -> None:
        try:
            barrier.wait(timeout=10)
            response = call(APIClient())
            with guard:
                statuses.append(response.status_code)
        finally:
            connection.close()

    threads = [threading.Thread(target=run, args=(call,)) for call in calls]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
    return sorted(statuses)


@pytest.fixture
def two_owners(transactional_db: None) -> tuple[Workspace, User, User]:  # noqa: ARG001
    first = UserFactory.create()
    second = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=first)
    MembershipFactory.create(workspace=workspace, user=second, role=Role.OWNER)
    return workspace, first, second


def test_concurrent_mutual_demotion_keeps_one_owner(
    two_owners: tuple[Workspace, User, User], monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace, first, second = two_owners
    first_auth, second_auth = auth(first), auth(second)

    statuses = _race(
        [
            lambda c: c.patch(
                member_url(workspace.slug, second.pk), {"role": "editor"}, **first_auth
            ),
            lambda c: c.patch(
                member_url(workspace.slug, first.pk), {"role": "editor"}, **second_auth
            ),
        ],
        monkeypatch,
    )

    # The loser was demoted by the winner first, so it is refused as a non-owner.
    assert statuses == [200, 403]
    assert sorted(_roles(workspace).values()) == ["editor", "owner"]


def test_concurrent_self_demotion_keeps_one_owner(
    two_owners: tuple[Workspace, User, User], monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace, first, second = two_owners
    first_auth, second_auth = auth(first), auth(second)

    statuses = _race(
        [
            lambda c: c.patch(
                member_url(workspace.slug, first.pk), {"role": "viewer"}, **first_auth
            ),
            lambda c: c.patch(
                member_url(workspace.slug, second.pk), {"role": "viewer"}, **second_auth
            ),
        ],
        monkeypatch,
    )

    assert statuses == [200, 409]
    assert sorted(_roles(workspace).values()) == ["owner", "viewer"]


def test_concurrent_leave_keeps_one_owner(
    two_owners: tuple[Workspace, User, User], monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace, first, second = two_owners
    first_auth, second_auth = auth(first), auth(second)

    statuses = _race(
        [
            lambda c: c.delete(member_url(workspace.slug, first.pk), **first_auth),
            lambda c: c.delete(member_url(workspace.slug, second.pk), **second_auth),
        ],
        monkeypatch,
    )

    assert statuses == [204, 409]
    assert list(_roles(workspace).values()) == ["owner"]


def test_concurrent_mutual_removal_keeps_one_owner(
    two_owners: tuple[Workspace, User, User], monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace, first, second = two_owners
    first_auth, second_auth = auth(first), auth(second)

    statuses = _race(
        [
            lambda c: c.delete(member_url(workspace.slug, second.pk), **first_auth),
            lambda c: c.delete(member_url(workspace.slug, first.pk), **second_auth),
        ],
        monkeypatch,
    )

    # The loser is no longer a member once the winner removed them.
    assert statuses == [204, 404]
    assert list(_roles(workspace).values()) == ["owner"]
