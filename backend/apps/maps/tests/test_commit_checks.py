"""Deferred checks at a real COMMIT, and bulk deletion of whole maps."""

from __future__ import annotations

from typing import Any

import pytest
from django.db import IntegrityError, transaction

from apps.accounts.tests.factories import UserFactory
from apps.maps import services
from apps.maps.models import Link, Map, Node, NodeViewState
from apps.maps.tests.factories import add_link, add_node, root_of
from apps.workspaces import services as workspace_services
from apps.workspaces.tests.factories import WorkspaceFactory

pytestmark = pytest.mark.django_db(transaction=True)


def test_committing_a_map_without_a_root_fails() -> None:
    owner = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)

    with pytest.raises(IntegrityError) as info, transaction.atomic():
        Map.objects.create(workspace=workspace, title="Rootless", created_by=owner)

    cause: Any = info.value.__cause__
    assert cause.diag.constraint_name == "maps_map_has_root"
    assert not Map.objects.exists()


def test_committing_a_cross_map_parent_fails() -> None:
    owner = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)
    first = services.create_map(workspace_id=workspace.pk, actor=owner, title="First")
    second = services.create_map(workspace_id=workspace.pk, actor=owner, title="Second")

    with pytest.raises(IntegrityError) as info, transaction.atomic():
        Node.objects.create(map=first, parent=root_of(second), position="a")

    cause: Any = info.value.__cause__
    assert cause.diag.constraint_name == "maps_node_parent_same_map"
    assert Node.objects.count() == 2


def test_the_service_commits_a_map_with_its_root() -> None:
    owner = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)

    created = services.create_map(workspace_id=workspace.pk, actor=owner, title="Committed")

    assert root_of(created).text == "Committed"


def test_deleting_a_workspace_removes_its_maps_in_bulk() -> None:
    owner = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)
    created = services.create_map(workspace_id=workspace.pk, actor=owner, title="Doomed")
    root = root_of(created)
    child = add_node(root, "child")
    add_node(child, "grandchild")
    add_link(root, child)
    NodeViewState.objects.create(user=owner, map=created, node=child, collapsed=True)
    keep = WorkspaceFactory.create(owner=owner)
    kept = services.create_map(workspace_id=keep.pk, actor=owner, title="Kept")

    workspace_services.delete_workspace(workspace_id=workspace.pk, actor=owner)

    assert list(Map.objects.values_list("id", flat=True)) == [kept.pk]
    assert list(Node.objects.values_list("map_id", flat=True)) == [kept.pk]
    assert not Link.objects.exists()
    assert not NodeViewState.objects.exists()
