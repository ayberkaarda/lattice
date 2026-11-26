from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import pytest

from apps.accounts.tests.factories import UserFactory
from apps.workspaces.models import Role
from apps.workspaces.tests.factories import (
    InvitationFactory,
    MembershipFactory,
    WorkspaceFactory,
)

if TYPE_CHECKING:
    from apps.accounts.models import User
    from apps.workspaces.models import Invitation, Workspace


@dataclass
class World:
    """A workspace with one member of each role, plus an outsider with their own workspace."""

    workspace: Workspace
    owner: User
    co_owner: User
    editor: User
    viewer: User
    subject: User
    outsider: User
    other: Workspace
    invitation: Invitation
    other_invitation: Invitation

    def actor(self, role: str) -> User | None:
        """Return the user acting as ``role`` (``None`` for anonymous)."""
        return {
            "owner": self.owner,
            "editor": self.editor,
            "viewer": self.viewer,
            "non_member": self.outsider,
            "anonymous": None,
        }[role]


@pytest.fixture
def user(db: None) -> User:  # noqa: ARG001
    return UserFactory.create()


@pytest.fixture
def world(db: None) -> World:  # noqa: ARG001
    owner = UserFactory.create(email="owner@example.com")
    workspace = WorkspaceFactory.create(owner=owner, slug="acme", name="Acme Secret Plans")
    co_owner = MembershipFactory.create(workspace=workspace, role=Role.OWNER).user
    editor = MembershipFactory.create(workspace=workspace, role=Role.EDITOR).user
    viewer = MembershipFactory.create(workspace=workspace, role=Role.VIEWER).user
    subject = MembershipFactory.create(workspace=workspace, role=Role.VIEWER).user
    outsider = UserFactory.create(email="outsider@example.com")
    other = WorkspaceFactory.create(owner=outsider, slug="globex", name="Globex Hidden")
    return World(
        workspace=workspace,
        owner=owner,
        co_owner=co_owner,
        editor=editor,
        viewer=viewer,
        subject=subject,
        outsider=outsider,
        other=other,
        invitation=InvitationFactory.create(workspace=workspace, email="pending@example.com"),
        other_invitation=InvitationFactory.create(workspace=other, email="elsewhere@example.com"),
    )
