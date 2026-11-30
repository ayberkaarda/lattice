"""Account deactivation keeps every workspace with active members owned by an active user."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import pytest

from apps.accounts import services
from apps.accounts.models import User
from apps.accounts.tests.factories import UserFactory
from apps.workspaces.models import Membership, Role
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory
from common.db import ResourceBusy
from common.exceptions import DomainConflict, DomainNotFound, Reason

if TYPE_CHECKING:
    from apps.workspaces.models import Workspace

pytestmark = pytest.mark.django_db


def _is_active(user: User) -> bool:
    return User.objects.values_list("is_active", flat=True).get(pk=user.pk)


def _roles(workspace: Workspace) -> dict[object, str]:
    return dict(Membership.objects.filter(workspace=workspace).values_list("user_id", "role"))


def test_sole_active_owner_with_active_members_is_refused(user: User) -> None:
    workspace = WorkspaceFactory.create(owner=user)
    MembershipFactory.create(workspace=workspace, role=Role.EDITOR)
    before = _roles(workspace)

    with pytest.raises(DomainConflict) as caught:
        services.deactivate_user(user.pk)

    assert caught.value.reason == Reason.LAST_OWNER
    assert caught.value.status_code == 409
    assert _is_active(user)
    assert _roles(workspace) == before


def test_inactive_co_owner_does_not_count_as_an_owner(user: User) -> None:
    workspace = WorkspaceFactory.create(owner=user)
    MembershipFactory.create(
        workspace=workspace, user=UserFactory.create(is_active=False), role=Role.OWNER
    )
    MembershipFactory.create(workspace=workspace, role=Role.VIEWER)

    with pytest.raises(DomainConflict) as caught:
        services.deactivate_user(user.pk)

    assert caught.value.reason == Reason.LAST_OWNER
    assert _is_active(user)


def test_refused_when_any_owned_workspace_would_lose_its_last_active_owner(user: User) -> None:
    shared = WorkspaceFactory.create(owner=user)
    MembershipFactory.create(workspace=shared, role=Role.OWNER)
    guarded = WorkspaceFactory.create(owner=user)
    MembershipFactory.create(workspace=guarded, role=Role.EDITOR)

    with pytest.raises(DomainConflict):
        services.deactivate_user(user.pk)

    assert _is_active(user)


def test_owner_with_an_active_co_owner_is_deactivated(user: User) -> None:
    workspace = WorkspaceFactory.create(owner=user)
    co_owner = MembershipFactory.create(workspace=workspace, role=Role.OWNER).user
    MembershipFactory.create(workspace=workspace, role=Role.EDITOR)

    assert services.deactivate_user(user.pk) is True

    assert not _is_active(user)
    assert _is_active(co_owner)
    # Memberships stay; authorization treats the inactive owner as a non-member.
    assert _roles(workspace)[user.pk] == "owner"


def test_only_member_of_a_solo_workspace_is_deactivated(user: User) -> None:
    workspace = WorkspaceFactory.create(owner=user)

    assert services.deactivate_user(user.pk) is True

    assert not _is_active(user)
    assert _roles(workspace) == {user.pk: "owner"}


def test_owner_whose_other_members_are_all_inactive_is_deactivated(user: User) -> None:
    workspace = WorkspaceFactory.create(owner=user)
    MembershipFactory.create(
        workspace=workspace, user=UserFactory.create(is_active=False), role=Role.EDITOR
    )

    assert services.deactivate_user(user.pk) is True
    assert not _is_active(user)


def test_non_owner_member_is_deactivated(user: User) -> None:
    workspace = WorkspaceFactory.create()
    MembershipFactory.create(workspace=workspace, user=user, role=Role.EDITOR)

    assert services.deactivate_user(user.pk) is True
    assert not _is_active(user)


def test_already_inactive_returns_false(user: User) -> None:
    User.objects.filter(pk=user.pk).update(is_active=False)

    assert services.deactivate_user(user.pk) is False


def test_unknown_user_is_not_found() -> None:
    with pytest.raises(DomainNotFound):
        services.deactivate_user(UserFactory.build().pk)


def test_a_workspace_joined_after_the_locks_restarts_the_transaction(
    user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = WorkspaceFactory.create(owner=user)
    MembershipFactory.create(workspace=workspace, role=Role.EDITOR)
    real = services._lock_member_workspaces  # noqa: SLF001
    calls: list[int] = []

    def misses_the_first_time(user_id: Any) -> list[Any]:  # noqa: ANN401
        calls.append(1)
        # The first attempt locks nothing, as if the membership had been
        # created after the workspace query.
        return [] if len(calls) == 1 else real(user_id)

    monkeypatch.setattr(services, "_lock_member_workspaces", misses_the_first_time)

    with pytest.raises(DomainConflict) as caught:
        services.deactivate_user(user.pk)

    assert caught.value.reason == Reason.LAST_OWNER
    assert len(calls) == 2
    assert _is_active(user)


def test_memberships_that_keep_changing_give_up_as_busy(
    user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    WorkspaceFactory.create(owner=user)
    monkeypatch.setattr(services, "_lock_member_workspaces", lambda user_id: [])  # noqa: ARG005

    with pytest.raises(ResourceBusy):
        services.deactivate_user(user.pk)

    assert _is_active(user)
