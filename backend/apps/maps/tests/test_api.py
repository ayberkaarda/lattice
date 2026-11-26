"""Map, snapshot and view-state endpoints: shapes, filters, limits and query counts."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from apps.maps import serializers
from apps.maps.models import Map, Node, NodeViewState
from apps.maps.tests.factories import add_link, add_node, make_map, root_of
from apps.maps.tests.helpers import map_url, maps_url, view_state_node_url
from apps.workspaces.tests.helpers import auth

if TYPE_CHECKING:
    from pytest_django.fixtures import Settings
    from rest_framework.test import APIClient

    from apps.maps.tests.conftest import MapWorld

MAP_KEYS = set(serializers.MapSerializer.Meta.fields)


def _limit(settings: Settings, **values: int) -> None:
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, **values}


def _queries(request: Any) -> tuple[int, Any]:  # noqa: ANN401
    with CaptureQueriesContext(connection) as context:
        response = request()
    assert response.status_code == 200, response.content
    return len(context.captured_queries), response


def _titles(response: Any) -> list[str]:  # noqa: ANN401
    assert response.status_code == 200, response.content
    return [item["title"] for item in response.json()["results"]]


# ---------------------------------------------------------------- list


def test_list_maps_of_a_workspace(api_client: APIClient, maps_world: MapWorld) -> None:
    response = api_client.get(maps_url("acme"), **auth(maps_world.viewer))

    assert response.status_code == 200
    assert response["Cache-Control"] == "no-store, private"
    results = response.json()["results"]
    assert {item["title"] for item in results} == {"Launch plan", "Old plan"}
    plan = next(item for item in results if item["title"] == "Launch plan")
    assert set(plan) == MAP_KEYS
    assert plan["workspace"] == "acme"
    assert (plan["node_count"], plan["link_count"], plan["version"]) == (3, 1, 0)


def test_list_search_order_and_archive_filter(api_client: APIClient, maps_world: MapWorld) -> None:
    make_map(maps_world.workspace, created_by=maps_world.owner, title="Budget")
    credentials = auth(maps_world.owner)
    url = maps_url("acme")

    assert _titles(api_client.get(url, {"ordering": "title"}, **credentials)) == [
        "Budget",
        "Launch plan",
        "Old plan",
    ]
    assert _titles(api_client.get(url, {"ordering": "-title"}, **credentials))[0] == "Old plan"
    assert _titles(api_client.get(url, {"search": "PLAN", "ordering": "title"}, **credentials)) == [
        "Launch plan",
        "Old plan",
    ]
    assert _titles(api_client.get(url, {"archived": "true"}, **credentials)) == ["Old plan"]
    assert sorted(_titles(api_client.get(url, {"archived": "false"}, **credentials))) == [
        "Budget",
        "Launch plan",
    ]
    assert _titles(api_client.get(url, {"search": "%", "ordering": "title"}, **credentials)) == []


@pytest.mark.parametrize(
    ("params", "field"),
    [
        ({"ordering": "version"}, "ordering"),
        ({"ordering": "workspace__name"}, "ordering"),
        ({"archived": "yes"}, "archived"),
        ({"search": "x" * 201}, "search"),
    ],
)
def test_list_rejects_bad_parameters(
    api_client: APIClient, maps_world: MapWorld, params: dict[str, str], field: str
) -> None:
    response = api_client.get(maps_url("acme"), params, **auth(maps_world.owner))

    assert response.status_code == 422
    assert field in response.json()["errors"]


def test_list_pages_with_keyset_cursors(api_client: APIClient, maps_world: MapWorld) -> None:
    for index in range(7):
        make_map(maps_world.workspace, created_by=maps_world.owner, title=f"Map {index}")
    credentials = auth(maps_world.owner)
    seen: list[str] = []
    url: str | None = maps_url("acme") + "?page_size=4&ordering=title"
    while url is not None:
        page = api_client.get(url, **credentials).json()
        seen.extend(item["id"] for item in page["results"])
        url = page["next"]

    assert len(seen) == len(set(seen)) == 9


def test_list_query_count_does_not_grow_with_maps(
    api_client: APIClient, maps_world: MapWorld
) -> None:
    credentials = auth(maps_world.owner)
    api_client.get(maps_url("acme"), **credentials)  # warm-up
    small, _ = _queries(lambda: api_client.get(maps_url("acme"), **credentials))
    for index in range(10):
        other = make_map(maps_world.workspace, created_by=maps_world.owner, title=f"More {index}")
        add_node(root_of(other), "child")
    large, response = _queries(lambda: api_client.get(maps_url("acme"), **credentials))
    assert large == small <= 8
    assert len(response.json()["results"]) == 12


# ---------------------------------------------------------------- create / read / rename


def test_create_map(api_client: APIClient, maps_world: MapWorld) -> None:
    response = api_client.post(
        maps_url("acme"), {"title": "  New map  ", "settings": {"x": 1}}, **auth(maps_world.editor)
    )

    assert response.status_code == 201, response.content
    body = response.json()
    assert set(body) == MAP_KEYS
    assert (body["title"], body["version"], body["settings"]) == ("New map", 0, {})
    assert (body["node_count"], body["link_count"]) == (1, 0)
    assert body["created_by"] == str(maps_world.editor.pk)
    created = Map.objects.get(pk=body["id"])
    assert root_of(created).text == "New map"


@pytest.mark.parametrize("title", ["", "   ", "x" * 201, "bad\u0000title", "a" + chr(0x202E) + "b"])
def test_create_map_validates_the_title(
    api_client: APIClient, maps_world: MapWorld, title: str
) -> None:
    before = Map.objects.count()

    response = api_client.post(maps_url("acme"), {"title": title}, **auth(maps_world.owner))

    assert response.status_code == 422
    assert response.json()["reason"] == "INVALID_PAYLOAD"
    assert Map.objects.count() == before


def test_create_map_reports_the_workspace_limit(
    api_client: APIClient, maps_world: MapWorld, settings: Settings
) -> None:
    _limit(settings, MAX_MAPS_PER_WORKSPACE=2)

    response = api_client.post(maps_url("acme"), {"title": "Over"}, **auth(maps_world.owner))

    assert response.status_code == 409
    body = response.json()
    assert (body["reason"], body["limit"], body["maximum"]) == (
        "LIMIT_EXCEEDED",
        "MAX_MAPS_PER_WORKSPACE",
        2,
    )


def test_read_map(api_client: APIClient, maps_world: MapWorld) -> None:
    response = api_client.get(map_url(maps_world.plan.pk), **auth(maps_world.viewer))

    assert response.status_code == 200
    assert response["Cache-Control"] == "no-store, private"
    assert response.json()["title"] == "Launch plan"


def test_rename_writes_the_title_only(api_client: APIClient, maps_world: MapWorld) -> None:
    response = api_client.patch(
        map_url(maps_world.plan.pk),
        {"title": "Renamed", "settings": {"layout": "radial"}, "version": 9, "workspace": "globex"},
        **auth(maps_world.editor),
    )

    assert response.status_code == 200, response.content
    refreshed = Map.objects.get(pk=maps_world.plan.pk)
    assert (refreshed.title, refreshed.settings, refreshed.version) == ("Renamed", {}, 0)
    assert refreshed.workspace_id == maps_world.workspace.pk


def test_empty_patch_changes_nothing(api_client: APIClient, maps_world: MapWorld) -> None:
    response = api_client.patch(map_url(maps_world.plan.pk), {}, **auth(maps_world.editor))

    assert response.status_code == 200
    assert response.json()["title"] == "Launch plan"


def test_archived_maps_reject_renames(api_client: APIClient, maps_world: MapWorld) -> None:
    response = api_client.patch(
        map_url(maps_world.old.pk), {"title": "X"}, **auth(maps_world.owner)
    )

    assert response.status_code == 409
    assert response.json()["reason"] == "MAP_ARCHIVED"


def test_archive_and_unarchive(api_client: APIClient, maps_world: MapWorld) -> None:
    credentials = auth(maps_world.owner)

    archived = api_client.post(map_url(maps_world.plan.pk, "archive/"), **credentials)
    unarchived = api_client.post(map_url(maps_world.plan.pk, "unarchive/"), **credentials)

    assert archived.status_code == unarchived.status_code == 200
    assert archived.json()["archived_at"] is not None
    assert unarchived.json()["archived_at"] is None


# ---------------------------------------------------------------- snapshot


def test_snapshot_shape(api_client: APIClient, maps_world: MapWorld) -> None:
    Map.objects.filter(pk=maps_world.plan.pk).update(version=5, settings={"layout": "radial"})

    response = api_client.get(map_url(maps_world.plan.pk, "snapshot/"), **auth(maps_world.viewer))

    assert response.status_code == 200
    assert response["Cache-Control"] == "no-store, private"
    body = response.json()
    assert set(body) == set(serializers.SnapshotSerializer().fields)
    assert (body["map_id"], body["version"], body["settings"]) == (
        str(maps_world.plan.pk),
        5,
        {"layout": "radial"},
    )
    root = body["nodes"][0]
    assert set(root) == set(serializers.SnapshotNodeSerializer().fields)
    assert (root["id"], root["parent_id"], root["text"]) == (
        str(maps_world.root.pk),
        None,
        "Launch plan",
    )
    assert [link["label"] for link in body["links"]] == ["relates"]
    assert set(body["links"][0]) == set(serializers.SnapshotLinkSerializer().fields)


def test_archived_maps_can_still_be_loaded(api_client: APIClient, maps_world: MapWorld) -> None:
    response = api_client.get(map_url(maps_world.old.pk, "snapshot/"), **auth(maps_world.viewer))

    assert response.status_code == 200
    assert [node["text"] for node in response.json()["nodes"]] == ["Old plan"]


def test_snapshot_query_count_does_not_grow_with_the_map(
    api_client: APIClient, maps_world: MapWorld
) -> None:
    credentials = auth(maps_world.viewer)
    url = map_url(maps_world.plan.pk, "snapshot/")
    api_client.get(url, **credentials)
    small, _ = _queries(lambda: api_client.get(url, **credentials))
    for index in range(30):
        node = add_node(maps_world.child, f"n{index}")
        add_link(maps_world.root, node)
    large, response = _queries(lambda: api_client.get(url, **credentials))
    assert large == small <= 15
    assert len(response.json()["nodes"]) == 33


# ---------------------------------------------------------------- view state


def test_view_state_round_trip(api_client: APIClient, maps_world: MapWorld) -> None:
    credentials = auth(maps_world.viewer)
    plan = maps_world.plan.pk

    put = api_client.put(
        view_state_node_url(plan, maps_world.child.pk), {"collapsed": True}, **credentials
    )
    api_client.put(
        view_state_node_url(plan, maps_world.root.pk), {"collapsed": False}, **credentials
    )
    mine = api_client.get(map_url(plan, "view-state/"), **credentials)
    theirs = api_client.get(map_url(plan, "view-state/"), **auth(maps_world.owner))

    assert put.status_code == 200
    assert put.json() == {"node_id": str(maps_world.child.pk), "collapsed": True}
    assert mine.status_code == 200
    assert mine["Cache-Control"] == "no-store, private"
    assert mine.json() == {"collapsed": [str(maps_world.child.pk)]}
    assert theirs.json() == {"collapsed": []}

    put_again = api_client.put(
        view_state_node_url(plan, maps_world.child.pk), {"collapsed": False}, **credentials
    )
    assert put_again.status_code == 200
    assert api_client.get(map_url(plan, "view-state/"), **credentials).json() == {"collapsed": []}
    assert NodeViewState.objects.filter(user=maps_world.viewer).count() == 2

    deleted = api_client.delete(view_state_node_url(plan, maps_world.child.pk), **credentials)
    assert deleted.status_code == 204
    assert NodeViewState.objects.filter(user=maps_world.viewer).count() == 1


def test_view_state_requires_a_live_node_of_the_map(
    api_client: APIClient, maps_world: MapWorld
) -> None:
    credentials = auth(maps_world.owner)
    plan = maps_world.plan.pk
    Node.objects.filter(pk=maps_world.grandchild.pk).update(
        deleted_at=timezone.now(), deleted_by_seq=1
    )

    deleted = api_client.put(
        view_state_node_url(plan, maps_world.grandchild.pk), {"collapsed": True}, **credentials
    )
    foreign = api_client.put(
        view_state_node_url(plan, maps_world.foreign_root.pk), {"collapsed": True}, **credentials
    )
    garbage = api_client.put(view_state_node_url(plan, "nope"), {"collapsed": True}, **credentials)
    clear_foreign = api_client.delete(
        view_state_node_url(plan, maps_world.foreign_root.pk), **credentials
    )
    clear_deleted = api_client.delete(
        view_state_node_url(plan, maps_world.grandchild.pk), **credentials
    )

    assert (deleted.status_code, deleted.json()["reason"]) == (409, "NODE_DELETED")
    assert foreign.status_code == garbage.status_code == clear_foreign.status_code == 404
    assert clear_deleted.status_code == 204
    assert not NodeViewState.objects.exists()


@pytest.mark.parametrize("body", [{}, {"collapsed": "maybe"}, {"collapsed": None}])
def test_view_state_validates_the_body(
    api_client: APIClient, maps_world: MapWorld, body: dict[str, Any]
) -> None:
    response = api_client.put(
        view_state_node_url(maps_world.plan.pk, maps_world.child.pk), body, **auth(maps_world.owner)
    )

    assert response.status_code == 422
    assert not NodeViewState.objects.exists()


def test_view_state_on_archived_maps_is_rejected(
    api_client: APIClient, maps_world: MapWorld
) -> None:
    credentials = auth(maps_world.viewer)
    url = view_state_node_url(maps_world.old.pk, maps_world.old_root.pk)

    put = api_client.put(url, {"collapsed": True}, **credentials)
    delete = api_client.delete(url, **credentials)
    read = api_client.get(map_url(maps_world.old.pk, "view-state/"), **credentials)

    assert (put.status_code, put.json()["reason"]) == (409, "MAP_ARCHIVED")
    assert (delete.status_code, delete.json()["reason"]) == (409, "MAP_ARCHIVED")
    assert read.json() == {"collapsed": []}


def test_view_state_rows_are_bounded_by_the_node_limit(
    api_client: APIClient, maps_world: MapWorld, settings: Settings
) -> None:
    _limit(settings, MAX_NODES_PER_MAP=2)
    credentials = auth(maps_world.editor)
    plan = maps_world.plan.pk
    for node in (maps_world.root, maps_world.child):
        assert (
            api_client.put(
                view_state_node_url(plan, node.pk), {"collapsed": True}, **credentials
            ).status_code
            == 200
        )

    over = api_client.put(
        view_state_node_url(plan, maps_world.grandchild.pk), {"collapsed": True}, **credentials
    )
    update = api_client.put(
        view_state_node_url(plan, maps_world.child.pk), {"collapsed": False}, **credentials
    )

    assert (over.status_code, over.json()["reason"]) == (409, "LIMIT_EXCEEDED")
    assert update.status_code == 200


def test_view_state_query_count_does_not_grow(api_client: APIClient, maps_world: MapWorld) -> None:
    credentials = auth(maps_world.viewer)
    url = map_url(maps_world.plan.pk, "view-state/")
    api_client.get(url, **credentials)
    small, _ = _queries(lambda: api_client.get(url, **credentials))
    for index in range(20):
        node = add_node(maps_world.child, f"n{index}")
        NodeViewState.objects.create(
            user=maps_world.viewer, map=maps_world.plan, node=node, collapsed=True
        )
    large, response = _queries(lambda: api_client.get(url, **credentials))
    assert large == small <= 9
    assert len(response.json()["collapsed"]) == 20
