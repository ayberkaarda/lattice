"""Query-count guards: the cost of one operation does not grow with the map.

Each operation is applied to a small map and to a map with hundreds of
extra nodes and links; both must issue the same number of queries. A
subtree delete and its undo issue the same number of queries for a subtree
of three nodes and one of sixty, and reading the log costs the same for a
short and a long page.
"""

from __future__ import annotations

import functools
import itertools
from typing import TYPE_CHECKING, Any

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext

from apps.maps import ordering
from apps.maps.models import Link, Node
from apps.maps.tests.factories import make_map, root_of
from apps.operations.tests.helpers import create_node, new_id, submit, undo, version
from apps.workspaces.tests.helpers import auth

if TYPE_CHECKING:
    from collections.abc import Callable

    from rest_framework.test import APIClient

    from apps.accounts.models import User
    from apps.maps.models import Map
    from apps.operations.tests.conftest import OpsWorld

EXTRA_NODES = 300


def _grow(target: Map, count: int) -> None:
    """Add ``count`` live children under the root and a link between each pair."""
    root = root_of(target)
    keys = ordering.spread(count)
    nodes = Node.objects.bulk_create(
        [Node(map=target, parent=root, position=key, text=f"n{i}") for i, key in enumerate(keys)]
    )
    Link.objects.bulk_create(
        [Link(map=target, source=a, target=b) for a, b in itertools.pairwise(nodes)]
    )


def _queries(action: Callable[[], Any]) -> int:
    with CaptureQueriesContext(connection) as captured:
        action()
    return len(captured.captured_queries)


def _scenario(target: Map, actor: User) -> dict[str, Callable[[], Any]]:
    """Prepare a node and a link on ``target`` and return one action per kind."""
    root = root_of(target)
    node_id = create_node(target, actor, root, "subject", style={"icon": "star"})["result"]["node"][
        "id"
    ]
    other_id = create_node(target, actor, root, "other")["result"]["node"]["id"]
    leaf_id = create_node(target, actor, node_id, "leaf")["result"]["node"]["id"]
    link_id = new_id()
    submit(
        target,
        actor,
        "link.create",
        {"link_id": link_id, "source_id": node_id, "target_id": other_id, "label": "l"},
    )
    return {
        "node.create": lambda: create_node(target, actor, root, "new", after=other_id),
        "node.update_text": lambda: submit(
            target, actor, "node.update_text", {"node_id": node_id, "text": "t", "prev_version": 1}
        ),
        "node.update_style": lambda: submit(
            target, actor, "node.update_style", {"node_id": node_id, "style_patch": {"icon": None}}
        ),
        "node.move": lambda: submit(
            target,
            actor,
            "node.move",
            {"node_id": leaf_id, "parent_id": other_id, "after_id": None},
        ),
        "link.update": lambda: submit(
            target, actor, "link.update", {"link_id": link_id, "label": None, "prev_version": 1}
        ),
        "map.update_settings": lambda: submit(
            target, actor, "map.update_settings", {"settings_patch": {"theme": "moss"}}
        ),
        "link.delete": lambda: submit(target, actor, "link.delete", {"link_id": link_id}),
        "link.create": lambda: submit(
            target,
            actor,
            "link.create",
            {"link_id": new_id(), "source_id": other_id, "target_id": node_id, "label": None},
        ),
        "node.delete": lambda: submit(
            target, actor, "node.delete", {"node_id": leaf_id, "base_seq": version(target)}
        ),
        "undo": lambda: undo(target, actor, version(target)),
    }


def test_per_operation_cost_does_not_grow_with_the_map(ops_world: OpsWorld) -> None:
    small = ops_world.map
    large = make_map(small.workspace, created_by=ops_world.owner, title="Large")
    _grow(large, EXTRA_NODES)
    small_actions = _scenario(small, ops_world.editor)
    large_actions = _scenario(large, ops_world.editor)

    counts = {
        kind: (_queries(small_actions[kind]), _queries(large_actions[kind]))
        for kind in small_actions
    }

    assert all(a == b for a, b in counts.values()), counts
    # One operation is a small, fixed number of statements.
    assert max(a for a, _ in counts.values()) <= 25, counts


def _undo_latest(target: Map, actor: User) -> None:
    undo(target, actor, version(target))


def _subtree(target: Map, actor: User, size: int) -> str:
    branch = create_node(target, actor, root_of(target), "branch")["result"]["node"]["id"]
    parent = branch
    for index in range(size - 1):
        created = create_node(target, actor, parent, str(index))["result"]["node"]["id"]
        if index % 5 == 0:
            parent = created
    return str(branch)


@pytest.mark.parametrize("step", ["delete", "undo"])
def test_subtree_delete_cost_does_not_grow_with_the_subtree(ops_world: OpsWorld, step: str) -> None:
    other = make_map(ops_world.map.workspace, created_by=ops_world.owner, title="Other")
    counts = []
    for target, size in ((ops_world.map, 3), (other, 60)):
        branch = _subtree(target, ops_world.editor, size)

        def delete(target: Map = target, branch: str = branch) -> None:
            submit(
                target,
                ops_world.editor,
                "node.delete",
                {"node_id": branch, "base_seq": version(target)},
            )

        if step == "undo":
            delete()
            counts.append(_queries(functools.partial(_undo_latest, target, ops_world.editor)))
        else:
            counts.append(_queries(delete))

    assert counts[0] == counts[1], counts


def test_reading_the_log_costs_the_same_for_any_page(
    api_client: APIClient, ops_world: OpsWorld
) -> None:
    for index in range(30):
        create_node(ops_world.map, ops_world.editor, ops_world.root, str(index))
    url = f"/api/v1/maps/{ops_world.map.pk}/operations/"
    credentials = auth(ops_world.viewer)
    api_client.get(f"{url}?since=0&page_size=1", **credentials)

    short = _queries(lambda: api_client.get(f"{url}?since=0&page_size=2", **credentials))
    long = _queries(lambda: api_client.get(f"{url}?since=0&page_size=30", **credentials))
    history = _queries(lambda: api_client.get(f"{url}?before=31", **credentials))

    assert short == long == history
