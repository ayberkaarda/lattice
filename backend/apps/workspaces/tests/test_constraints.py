"""Database constraints and triggers back the service-layer rules."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import pytest
from django.db import IntegrityError, connection, transaction
from django.db.models import ProtectedError
from django.utils import timezone

from apps.accounts.tests.factories import UserFactory
from apps.workspaces.models import Invitation, Membership, Role, Workspace
from apps.workspaces.tests.factories import (
    InvitationFactory,
    MembershipFactory,
    WorkspaceFactory,
)

if TYPE_CHECKING:
    from apps.accounts.models import User

pytestmark = pytest.mark.django_db


def _immediate() -> None:
    """Check deferred constraints at once (tests never commit)."""
    with connection.cursor() as cursor:
        cursor.execute("SET CONSTRAINTS ALL IMMEDIATE")


def _violates(constraint: str) -> Any:  # noqa: ANN401
    return pytest.raises(IntegrityError, match=constraint)


@pytest.mark.parametrize(
    ("field", "value", "constraint"),
    [
        ("slug", "Upper-Case", "workspaces_workspace_slug_format"),
        ("slug", "trailing-", "workspaces_workspace_slug_format"),
        ("slug", "a--b", "workspaces_workspace_slug_format"),
        ("slug", "ab", "workspaces_workspace_slug_length"),
        ("slug", "a" * 61, "workspaces_workspace_slug_length"),
        ("name", "   ", "workspaces_workspace_name_not_blank"),
        ("plan", "enterprise", "workspaces_workspace_plan_valid"),
    ],
)
def test_workspace_check_constraints(user: User, field: str, value: str, constraint: str) -> None:
    values: dict[str, Any] = {"slug": "valid-slug", "name": "Valid", "plan": "free"}
    values[field] = value
    with _violates(constraint), transaction.atomic():
        Workspace.objects.create(created_by=user, **values)


def test_slug_is_unique(user: User) -> None:
    WorkspaceFactory.create(slug="taken")

    with _violates("workspaces_workspace_slug_key"), transaction.atomic():
        Workspace.objects.create(created_by=user, slug="taken", name="Again")


def test_slug_cannot_change(user: User) -> None:
    workspace = WorkspaceFactory.create(owner=user, slug="fixed")

    with _violates("workspaces_workspace_slug_immutable"), transaction.atomic():
        Workspace.objects.filter(pk=workspace.pk).update(slug="moved")
    # Saving every column (slug unchanged) is fine.
    workspace.name = "Renamed"
    workspace.save()


def test_membership_constraints(user: User) -> None:
    workspace = WorkspaceFactory.create()
    MembershipFactory.create(workspace=workspace, user=user)

    with _violates("workspaces_membership_unique_user"), transaction.atomic():
        Membership.objects.create(workspace=workspace, user=user, role=Role.VIEWER)
    with _violates("workspaces_membership_role_valid"), transaction.atomic():
        Membership.objects.create(workspace=workspace, user=UserFactory.create(), role="admin")


def test_workspace_without_owner_cannot_commit(user: User) -> None:
    _immediate()
    with _violates("workspaces_workspace_has_owner"), transaction.atomic():
        Workspace.objects.create(created_by=user, slug="orphan", name="Orphan")


def test_last_owner_cannot_be_demoted_or_deleted_in_the_database(user: User) -> None:
    workspace = WorkspaceFactory.create(owner=user)
    editor = MembershipFactory.create(workspace=workspace, role=Role.EDITOR)
    owner = Membership.objects.get(workspace=workspace, user=user)
    elsewhere = WorkspaceFactory.create()
    co_owner = UserFactory.create()
    _immediate()

    with _violates("workspaces_workspace_has_owner"), transaction.atomic():
        Membership.objects.filter(pk=owner.pk).update(role=Role.EDITOR)
    with _violates("workspaces_workspace_has_owner"), transaction.atomic():
        Membership.objects.filter(pk=owner.pk).delete()
    with _violates("workspaces_workspace_has_owner"), transaction.atomic():
        Membership.objects.filter(pk=owner.pk).update(workspace=elsewhere)

    # Other members can go, and an owner can step down once another owner exists.
    with transaction.atomic():
        editor.delete()
        Membership.objects.create(workspace=workspace, user=co_owner, role=Role.OWNER)
        Membership.objects.filter(pk=owner.pk).update(role=Role.VIEWER)
    # Deleting the workspace removes its memberships first; checked at commit, it passes.
    with connection.cursor() as cursor:
        cursor.execute("SET CONSTRAINTS ALL DEFERRED")
    with transaction.atomic():
        workspace.delete()
    _immediate()
    assert not Workspace.objects.filter(pk=workspace.pk).exists()


@pytest.mark.parametrize(
    ("changes", "constraint"),
    [
        ({"role": "owner"}, "workspaces_invitation_role_valid"),
        ({"token_hash": b"short"}, "workspaces_invitation_hash_length"),
        ({"expires_at": "created"}, "workspaces_invitation_expires_after_creation"),
        ({"accepted_at": "now"}, "workspaces_invitation_accepted_pair"),
        ({"accepted": True, "revoked_at": "now"}, "workspaces_invitation_accepted_or_revoked"),
    ],
)
def test_invitation_check_constraints(user: User, changes: dict[str, Any], constraint: str) -> None:
    now = timezone.now()
    invitation = InvitationFactory.create(created_at=now)
    values: dict[str, Any] = {}
    for key, value in changes.items():
        if key == "accepted":
            values.update(accepted_at=now, accepted_by=user)
        elif value in {"now", "created"}:
            values[key] = now
        else:
            values[key] = value

    with _violates(constraint), transaction.atomic():
        Invitation.objects.filter(pk=invitation.pk).update(**values)


def test_one_open_invitation_per_workspace_and_address() -> None:
    first = InvitationFactory.create(email="dup@example.com")

    with _violates("workspaces_invitation_one_open_per_email"), transaction.atomic():
        InvitationFactory.create(workspace=first.workspace, email="DUP@example.com")

    first.revoked_at = timezone.now()
    first.save(update_fields=["revoked_at"])
    InvitationFactory.create(workspace=first.workspace, email="dup@example.com")
    InvitationFactory.create(email="dup@example.com")


def test_token_hash_is_unique() -> None:
    InvitationFactory.create(token_hash=b"\x01" * 32)

    with _violates("workspaces_invitation_token_hash_key"), transaction.atomic():
        InvitationFactory.create(token_hash=b"\x01" * 32)


def test_users_with_memberships_cannot_be_deleted(user: User) -> None:
    WorkspaceFactory.create(owner=user)

    with pytest.raises(ProtectedError):
        user.delete()


def test_str_never_contains_tokens() -> None:
    invitation = InvitationFactory.create(token_hash=b"\x02" * 32)
    membership = Membership.objects.select_related("workspace").get(workspace=invitation.workspace)

    assert str(invitation) == f"invitation:{invitation.workspace_id}:{invitation.id}"
    assert str(membership.workspace) == membership.workspace.slug
    assert str(membership) == f"owner:{membership.workspace_id}:{membership.user_id}"
