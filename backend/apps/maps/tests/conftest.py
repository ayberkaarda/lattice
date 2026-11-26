from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import pytest
from django.utils import timezone

from apps.accounts.tests.factories import UserFactory
from apps.maps.tests.factories import add_link, add_node, make_map, root_of
from apps.workspaces.models import Role
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory

if TYPE_CHECKING:
    from apps.accounts.models import User
    from apps.maps.models import Link, Map, Node
    from apps.workspaces.models import Workspace


@dataclass
class MapWorld:
    """Workspace ``acme`` with one member per role and three maps, plus ``globex``.

    ``plan`` is a live map with a small tree and a link, ``old`` is archived
    and ``foreign`` belongs to ``globex``, where only ``outsider`` is a member.
    """

    workspace: Workspace
    owner: User
    editor: User
    viewer: User
    outsider: User
    other: Workspace
    plan: Map
    root: Node
    child: Node
    grandchild: Node
    link: Link
    old: Map
    old_root: Node
    foreign: Map
    foreign_root: Node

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
def maps_world(db: None) -> MapWorld:  # noqa: ARG001
    owner = UserFactory.create(email="owner@example.com")
    workspace = WorkspaceFactory.create(owner=owner, slug="acme", name="Acme Secret Plans")
    editor = MembershipFactory.create(workspace=workspace, role=Role.EDITOR).user
    viewer = MembershipFactory.create(workspace=workspace, role=Role.VIEWER).user
    outsider = UserFactory.create(email="outsider@example.com")
    other = WorkspaceFactory.create(owner=outsider, slug="globex", name="Globex Hidden")
    plan = make_map(workspace, created_by=owner, title="Launch plan")
    root = root_of(plan)
    child = add_node(root, "Confidential child")
    grandchild = add_node(child, "Deep secret")
    link = add_link(root, grandchild, label="relates")
    old = make_map(workspace, created_by=owner, title="Old plan", archived_at=timezone.now())
    foreign = make_map(other, created_by=outsider, title="Globex roadmap")
    return MapWorld(
        workspace=workspace,
        owner=owner,
        editor=editor,
        viewer=viewer,
        outsider=outsider,
        other=other,
        plan=plan,
        root=root,
        child=child,
        grandchild=grandchild,
        link=link,
        old=old,
        old_root=root_of(old),
        foreign=foreign,
        foreign_root=root_of(foreign),
    )
