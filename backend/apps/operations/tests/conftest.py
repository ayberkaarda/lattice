"""Fixtures of the operation engine tests."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import pytest

from apps.accounts.tests.factories import UserFactory
from apps.maps.tests.conftest import MapWorld, maps_world
from apps.maps.tests.factories import make_map, root_of
from apps.workspaces.models import Role
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory

if TYPE_CHECKING:
    from apps.accounts.models import User
    from apps.maps.models import Map, Node

__all__ = ["MapWorld", "OpsWorld", "maps_world", "ops_world"]


@dataclass
class OpsWorld:
    """A workspace with an owner, two editors and a viewer, and one empty map."""

    owner: User
    editor: User
    other: User
    viewer: User
    map: Map
    root: Node


@pytest.fixture
def ops_world(db: None) -> OpsWorld:  # noqa: ARG001
    owner = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)
    editor = MembershipFactory.create(workspace=workspace, role=Role.EDITOR).user
    other = MembershipFactory.create(workspace=workspace, role=Role.EDITOR).user
    viewer = MembershipFactory.create(workspace=workspace, role=Role.VIEWER).user
    created = make_map(workspace, created_by=owner, title="Board")
    return OpsWorld(
        owner=owner, editor=editor, other=other, viewer=viewer, map=created, root=root_of(created)
    )
