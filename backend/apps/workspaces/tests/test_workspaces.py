from __future__ import annotations

import re
from typing import TYPE_CHECKING

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext

from apps.accounts.tests.factories import UserFactory
from apps.workspaces import services
from apps.workspaces.models import Invitation, Membership, Role, Workspace
from apps.workspaces.tests.factories import (
    InvitationFactory,
    MembershipFactory,
    WorkspaceFactory,
)
from apps.workspaces.tests.helpers import WORKSPACES, auth, workspace_url
from common.exceptions import DomainNotFound, DomainPermissionDenied

if TYPE_CHECKING:
    from rest_framework.test import APIClient

    from apps.accounts.models import User

pytestmark = pytest.mark.django_db

SLUG = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")


def test_create_makes_the_creator_the_first_owner(api_client: APIClient, user: User) -> None:
    response = api_client.post(
        WORKSPACES,
        {"name": "  Product Team  ", "slug": "chosen", "plan": "team", "id": "x"},
        **auth(user),
    )

    assert response.status_code == 201, response.content
    body = response.json()
    assert set(body) == {"id", "slug", "name", "plan", "role", "created_by", "created_at"}
    assert body["name"] == "Product Team"
    assert body["role"] == "owner"
    assert body["plan"] == "free"
    assert body["created_by"] == str(user.pk)
    assert body["slug"].startswith("product-team-")
    assert body["slug"] != "chosen"
    assert SLUG.match(body["slug"])
    workspace = Workspace.objects.get()
    membership = Membership.objects.get()
    assert (membership.workspace_id, membership.user_id, membership.role) == (
        workspace.pk,
        user.pk,
        Role.OWNER,
    )
    assert membership.invited_by_id is None


@pytest.mark.parametrize(
    ("name", "prefix"),
    [("Ünïcödé Ärger", "unicode-arger-"), ("日本語", "workspace-"), ("x" * 100, "x" * 51 + "-")],
)
def test_slug_is_derived_from_the_name_with_a_random_suffix(
    user: User, name: str, prefix: str
) -> None:
    first = services.create_workspace(creator=user, name=name)
    second = services.create_workspace(creator=user, name=name)

    for workspace in (first, second):
        assert str(workspace.slug).startswith(prefix)
        assert len(workspace.slug) <= 60
        assert SLUG.match(workspace.slug)
    assert first.slug != second.slug


def test_slug_collisions_are_retried(user: User, monkeypatch: pytest.MonkeyPatch) -> None:
    WorkspaceFactory.create(slug="taken-aaaaaaaa")
    candidates = iter(["taken-aaaaaaaa", "taken-aaaaaaaa", "fresh-bbbbbbbb"])
    monkeypatch.setattr(services, "_candidate_slug", lambda _name: next(candidates))

    workspace = services.create_workspace(creator=user, name="Taken")

    assert workspace.slug == "fresh-bbbbbbbb"
    assert Workspace.objects.filter(created_by=user).count() == 1


def test_slug_generation_gives_up_after_repeated_collisions(
    user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    WorkspaceFactory.create(slug="taken-aaaaaaaa")
    monkeypatch.setattr(services, "_candidate_slug", lambda _name: "taken-aaaaaaaa")

    with pytest.raises(RuntimeError, match="unique workspace slug"):
        services.create_workspace(creator=user, name="Taken")


@pytest.mark.parametrize(
    "payload",
    [
        {},
        {"name": ""},
        {"name": "   "},
        {"name": "x" * 101},
        {"name": "bad\u0000name"},
        {"name": "bad\u200bname"},
        {"name": "bad\nname"},
        {"name": ["x"]},
    ],
)
def test_create_rejects_invalid_names(
    api_client: APIClient, user: User, payload: dict[str, object]
) -> None:
    response = api_client.post(WORKSPACES, payload, **auth(user))

    assert response.status_code == 422
    assert response.json()["reason"] == "INVALID_PAYLOAD"
    assert "name" in response.json()["errors"]
    assert not Workspace.objects.exists()


def test_list_contains_only_my_workspaces_with_my_role(api_client: APIClient, user: User) -> None:
    owned = WorkspaceFactory.create(owner=user, name="Mine")
    viewed = MembershipFactory.create(user=user, role=Role.VIEWER).workspace
    WorkspaceFactory.create(name="Not mine")

    response = api_client.get(WORKSPACES, **auth(user))

    assert response.status_code == 200
    results = {item["slug"]: item["role"] for item in response.json()["results"]}
    assert results == {owned.slug: "owner", viewed.slug: "viewer"}


def test_list_is_paginated_and_ordered_by_allowlist(api_client: APIClient, user: User) -> None:
    for name in ("charlie", "alpha", "bravo"):
        WorkspaceFactory.create(owner=user, name=name)
    credentials = auth(user)

    first = api_client.get(WORKSPACES, {"ordering": "name", "page_size": "2"}, **credentials)
    assert first.status_code == 200
    page = first.json()
    assert [item["name"] for item in page["results"]] == ["alpha", "bravo"]
    second = api_client.get(page["next"], **credentials)
    assert [item["name"] for item in second.json()["results"]] == ["charlie"]
    assert second.json()["next"] is None

    newest = api_client.get(WORKSPACES, **credentials).json()["results"]
    assert [item["name"] for item in newest] == ["bravo", "alpha", "charlie"]

    rejected = api_client.get(WORKSPACES, {"ordering": "created_by"}, **credentials)
    assert rejected.status_code == 422
    assert rejected.json()["errors"] == {"ordering": ["Unsupported ordering field."]}


def test_list_query_count_is_constant(api_client: APIClient, user: User) -> None:
    credentials = auth(user)
    WorkspaceFactory.create(owner=user)
    with CaptureQueriesContext(connection) as one:
        api_client.get(WORKSPACES, **credentials)
    for _ in range(6):
        workspace = WorkspaceFactory.create()
        MembershipFactory.create(workspace=workspace, user=user)
    with CaptureQueriesContext(connection) as many:
        response = api_client.get(WORKSPACES, **credentials)

    assert len(response.json()["results"]) == 7
    # Session check + one page.
    assert len(one) == len(many) == 2


def test_retrieve_query_count(api_client: APIClient, user: User) -> None:
    workspace = WorkspaceFactory.create(owner=user)
    credentials = auth(user)

    with CaptureQueriesContext(connection) as queries:
        response = api_client.get(workspace_url(workspace.slug), **credentials)

    assert response.status_code == 200
    assert response.json()["role"] == "owner"
    assert len(queries) == 2


@pytest.mark.parametrize("path", ["", "members/", "invitations/"])
def test_overlong_slug_is_not_found_without_a_lookup(
    api_client: APIClient, user: User, path: str
) -> None:
    credentials = auth(user)
    with CaptureQueriesContext(connection) as queries:
        response = api_client.get(workspace_url("a" * 61) + path, **credentials)

    assert response.status_code == 404
    assert len(queries) == 1


def test_slug_lookup_is_case_insensitive(api_client: APIClient, user: User) -> None:
    workspace = WorkspaceFactory.create(owner=user, slug="mixed-case")

    response = api_client.get(workspace_url("Mixed-CASE"), **auth(user))

    assert response.status_code == 200
    assert response.json()["id"] == str(workspace.pk)


def test_rename_writes_only_the_name(api_client: APIClient, user: User) -> None:
    workspace = WorkspaceFactory.create(owner=user, slug="keep-me", name="Old")
    other = UserFactory.create()

    response = api_client.patch(
        workspace_url("keep-me"),
        {
            "name": "New",
            "slug": "changed",
            "plan": "team",
            "created_by": str(other.pk),
            "id": "00000000-0000-0000-0000-000000000000",
        },
        **auth(user),
    )

    assert response.status_code == 200
    assert response.json()["name"] == "New"
    workspace.refresh_from_db()
    assert (workspace.slug, workspace.name, workspace.plan, workspace.created_by_id) == (
        "keep-me",
        "New",
        "free",
        user.pk,
    )


def test_rename_without_writable_fields_changes_nothing(api_client: APIClient, user: User) -> None:
    workspace = WorkspaceFactory.create(owner=user, name="Same")

    response = api_client.patch(workspace_url(workspace.slug), {"slug": "x"}, **auth(user))
    unchanged = api_client.patch(workspace_url(workspace.slug), {"name": "Same"}, **auth(user))

    assert response.status_code == unchanged.status_code == 200
    assert response.json()["name"] == "Same"


def test_rename_rejects_invalid_name(api_client: APIClient, user: User) -> None:
    workspace = WorkspaceFactory.create(owner=user, name="Keep")

    response = api_client.patch(workspace_url(workspace.slug), {"name": " "}, **auth(user))

    assert response.status_code == 422
    workspace.refresh_from_db()
    assert workspace.name == "Keep"


def test_delete_removes_memberships_and_invitations(api_client: APIClient, user: User) -> None:
    workspace = WorkspaceFactory.create(owner=user)
    MembershipFactory.create(workspace=workspace, role=Role.EDITOR)
    InvitationFactory.create(workspace=workspace)
    survivor = WorkspaceFactory.create(owner=user)

    response = api_client.delete(workspace_url(workspace.slug), **auth(user))

    assert response.status_code == 204
    assert list(Workspace.objects.values_list("id", flat=True)) == [survivor.pk]
    assert not Invitation.objects.exists()
    assert list(Membership.objects.values_list("workspace_id", flat=True)) == [survivor.pk]
    assert api_client.get(workspace_url(workspace.slug), **auth(user)).status_code == 404


def test_role_change_takes_effect_on_the_next_request(api_client: APIClient, user: User) -> None:
    workspace = WorkspaceFactory.create()
    membership = MembershipFactory.create(workspace=workspace, user=user, role=Role.OWNER)
    credentials = auth(user)
    assert (
        api_client.patch(workspace_url(workspace.slug), {"name": "A"}, **credentials).status_code
        == 200
    )

    Membership.objects.filter(pk=membership.pk).update(role=Role.VIEWER)
    assert (
        api_client.patch(workspace_url(workspace.slug), {"name": "B"}, **credentials).status_code
        == 403
    )

    Membership.objects.filter(pk=membership.pk).delete()
    assert api_client.get(workspace_url(workspace.slug), **credentials).status_code == 404


def test_services_recheck_the_role_under_the_lock(user: User) -> None:
    """A caller demoted after the view's check is still refused by the service."""
    workspace = WorkspaceFactory.create()
    MembershipFactory.create(workspace=workspace, user=user, role=Role.VIEWER)
    stranger = UserFactory.create()

    with pytest.raises(DomainPermissionDenied):
        services.rename_workspace(workspace_id=workspace.pk, actor=user, name="X")
    with pytest.raises(DomainPermissionDenied):
        services.delete_workspace(workspace_id=workspace.pk, actor=user)
    with pytest.raises(DomainNotFound):
        services.rename_workspace(workspace_id=workspace.pk, actor=stranger, name="X")
    with pytest.raises(DomainNotFound):
        services.delete_workspace(workspace_id=Workspace().pk, actor=user)
