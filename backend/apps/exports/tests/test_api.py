"""The export endpoint: documents, headers, validation, limits and large maps."""

from __future__ import annotations

import datetime as dt
import json
import uuid
from typing import TYPE_CHECKING, Any

import pytest
import time_machine
from django.conf import settings
from django.utils import timezone

from apps.exports import views
from apps.exports.tests.helpers import read
from apps.exports.throttles import ExportThrottle
from apps.maps import limits, locking, ordering
from apps.maps import selectors as map_selectors
from apps.maps.models import Link, Map, Node
from apps.maps.tests.factories import add_link, add_node, make_map, root_of
from apps.workspaces.tests.helpers import auth

if TYPE_CHECKING:
    from pytest_django import DjangoAssertNumQueries
    from rest_framework.test import APIClient

    from apps.accounts.models import User
    from apps.maps.tests.conftest import MapWorld
    from apps.workspaces.models import Workspace


def _url(target: Map | uuid.UUID, query: str = "?kind=markdown") -> str:
    map_id = target.pk if isinstance(target, Map) else target
    return f"/api/v1/maps/{map_id}/export/{query}"


def _export(client: APIClient, target: Map, user: User, kind: str) -> Any:  # noqa: ANN401
    response = client.get(_url(target, f"?kind={kind}"), **auth(user))
    assert response.status_code == 200, response.content
    response.body = read(response)  # type: ignore[attr-defined]
    return response


PLAN_MARKDOWN = """\
# Launch plan

- Launch plan → [Deep secret] (relates)
  - Confidential child
    - Deep secret
"""


def test_markdown_export(api_client: APIClient, maps_world: MapWorld) -> None:
    response = _export(api_client, maps_world.plan, maps_world.viewer, "markdown")

    assert response["Content-Type"] == "text/markdown; charset=utf-8"
    assert response["Content-Disposition"] == 'attachment; filename="launch-plan.md"'
    assert response["Cache-Control"] == "no-store, private"
    assert response["X-Content-Type-Options"] == "nosniff"
    assert response.body.decode() == PLAN_MARKDOWN


@time_machine.travel(dt.datetime(2026, 11, 26, 8, 0, tzinfo=dt.UTC), tick=False)
def test_json_export(api_client: APIClient, maps_world: MapWorld) -> None:
    world = maps_world

    response = _export(api_client, world.plan, world.editor, "json")

    assert response["Content-Type"] == "application/json"
    assert response["Content-Disposition"] == 'attachment; filename="launch-plan.json"'
    document = json.loads(response.body)
    assert document == {
        "schema_version": 1,
        "exported_at": "2026-11-26T08:00:00Z",
        "map_id": str(world.plan.pk),
        "title": "Launch plan",
        "version": 0,
        "settings": {},
        "nodes": [
            {
                "id": str(world.root.pk),
                "parent_id": None,
                "position": world.root.position,
                "text": "Launch plan",
                "style": {},
                "version": 1,
            },
            {
                "id": str(world.child.pk),
                "parent_id": str(world.root.pk),
                "position": world.child.position,
                "text": "Confidential child",
                "style": {},
                "version": 1,
            },
            {
                "id": str(world.grandchild.pk),
                "parent_id": str(world.child.pk),
                "position": world.grandchild.position,
                "text": "Deep secret",
                "style": {},
                "version": 1,
            },
        ],
        "links": [
            {
                "id": str(world.link.pk),
                "source_id": str(world.root.pk),
                "target_id": str(world.grandchild.pk),
                "label": "relates",
                "version": 1,
            }
        ],
    }


def test_json_export_matches_the_snapshot(api_client: APIClient, maps_world: MapWorld) -> None:
    snapshot = api_client.get(
        f"/api/v1/maps/{maps_world.plan.pk}/snapshot/", **auth(maps_world.owner)
    ).json()

    document = json.loads(_export(api_client, maps_world.plan, maps_world.owner, "json").body)

    assert {key: document[key] for key in snapshot} == snapshot


def test_non_ascii_text_is_utf8(api_client: APIClient, maps_world: MapWorld) -> None:
    add_node(maps_world.root, "Ümlaut 中文 😀")

    markdown = _export(api_client, maps_world.plan, maps_world.owner, "markdown")
    document = _export(api_client, maps_world.plan, maps_world.owner, "json")

    assert "  - Ümlaut 中文 😀\n" in markdown.body.decode("utf-8")
    assert "Ümlaut 中文 😀" in document.body.decode("utf-8")


def test_deleted_nodes_and_links_are_left_out(api_client: APIClient, maps_world: MapWorld) -> None:
    world = maps_world
    gone = add_node(world.root, "Removed branch")
    add_node(gone, "Removed leaf", deleted_at=timezone.now(), deleted_by_seq=1)
    Node.objects.filter(pk=gone.pk).update(deleted_at=timezone.now(), deleted_by_seq=1)
    Link.objects.filter(pk=world.link.pk).update(deleted_at=timezone.now(), deleted_by_seq=1)

    markdown = _export(api_client, world.plan, world.owner, "markdown").body.decode()
    document = json.loads(_export(api_client, world.plan, world.owner, "json").body)

    assert "Removed" not in markdown
    assert "→" not in markdown
    assert [node["text"] for node in document["nodes"]] == [
        "Launch plan",
        "Confidential child",
        "Deep secret",
    ]
    assert document["links"] == []


def test_collapse_state_is_ignored(api_client: APIClient, maps_world: MapWorld) -> None:
    api_client.put(
        f"/api/v1/maps/{maps_world.plan.pk}/view-state/nodes/{maps_world.child.pk}/",
        {"collapsed": True},
        **auth(maps_world.viewer),
    )

    response = _export(api_client, maps_world.plan, maps_world.viewer, "markdown")

    assert response.body.decode() == PLAN_MARKDOWN


def test_hostile_text_is_escaped_end_to_end(api_client: APIClient, maps_world: MapWorld) -> None:
    hostile = add_node(maps_world.child, "<script>alert(1)</script>\n# [x](javascript:alert(1))")
    add_link(hostile, maps_world.root, label="<b>label</b>")

    markdown = _export(api_client, maps_world.plan, maps_world.owner, "markdown").body.decode()

    assert markdown.splitlines()[-1] == (
        "    - \\<script\\>alert\\(1\\)\\<\\/script\\> \\# \\[x\\]\\(javascript\\:alert\\(1\\)\\)"
        " → [Launch plan] (\\<b\\>label\\<\\/b\\>)"
    )
    assert "<script>" not in markdown


def test_archived_maps_can_be_exported(api_client: APIClient, maps_world: MapWorld) -> None:
    response = _export(api_client, maps_world.old, maps_world.viewer, "markdown")

    assert response.body.decode() == "# Old plan\n\n- Old plan\n"


def test_the_accept_header_does_not_matter(api_client: APIClient, maps_world: MapWorld) -> None:
    markdown = api_client.get(
        _url(maps_world.plan), HTTP_ACCEPT="text/markdown", **auth(maps_world.owner)
    )
    odd = api_client.get(
        _url(maps_world.plan, "?kind=json"), HTTP_ACCEPT="image/png", **auth(maps_world.owner)
    )
    problem = api_client.get(
        _url(maps_world.plan, "?kind=pdf"), HTTP_ACCEPT="text/markdown", **auth(maps_world.owner)
    )

    assert markdown.status_code == 200
    assert odd.status_code == 200
    assert problem.status_code == 422
    assert problem["Content-Type"] == "application/problem+json"


@pytest.mark.parametrize("query", ["", "?kind=", "?kind=pdf", "?kind=MARKDOWN", "?format=json"])
def test_kind_is_required_and_validated(
    api_client: APIClient, maps_world: MapWorld, query: str
) -> None:
    response = api_client.get(_url(maps_world.plan, query), **auth(maps_world.owner))

    assert response.status_code == 422
    body = response.json()
    assert body["reason"] == "INVALID_PAYLOAD"
    assert body["errors"] == {"kind": ["Must be one of: markdown, json."]}


def test_non_members_get_404_before_the_query_is_validated(
    api_client: APIClient, maps_world: MapWorld
) -> None:
    for url in (_url(maps_world.plan, "?kind=pdf"), "/api/v1/maps/not-a-uuid/export/?kind=json"):
        response = api_client.get(url, **auth(maps_world.outsider))
        assert response.status_code == 404
        assert response.json()["reason"] == "NOT_FOUND"


def test_unknown_maps_are_not_found(api_client: APIClient, maps_world: MapWorld) -> None:
    response = api_client.get(_url(uuid.uuid7()), **auth(maps_world.owner))

    assert response.status_code == 404


@pytest.mark.parametrize(("limit", "maximum"), [("MAX_NODES_PER_MAP", 2), ("MAX_LINKS_PER_MAP", 0)])
def test_exports_are_bounded_by_the_map_size_limits(
    api_client: APIClient,
    maps_world: MapWorld,
    settings: Any,  # noqa: ANN401
    limit: str,
    maximum: int,
) -> None:
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, limit: maximum}

    for kind in ("markdown", "json"):
        response = api_client.get(_url(maps_world.plan, f"?kind={kind}"), **auth(maps_world.owner))
        assert response.status_code == 409
        assert response.json()["reason"] == "LIMIT_EXCEEDED"
        assert response.json()["limit"] == limit
        assert response.json()["maximum"] == maximum


# ---------------------------------------------------------------- size


def _bulk_tree(workspace: Workspace, owner: User, *, depth: int, width: int, total: int) -> Map:
    """A map with ``total`` live nodes: a chain of ``depth`` levels plus a wide fan."""
    target = make_map(workspace, created_by=owner, title="Big")
    root = root_of(target)
    keys = ordering.spread(width + 1)
    rows: list[Node] = []
    parent_id, position = root.pk, keys[0]
    for _ in range(1, depth):
        row = Node(id=uuid.uuid7(), map=target, parent_id=parent_id, position=position, text="d")
        rows.append(row)
        parent_id, position = row.pk, ordering.FIRST_KEY
    fan = total - depth
    hubs = [
        Node(id=uuid.uuid7(), map=target, parent_id=root.pk, position=key, text=f"hub {i}")
        for i, key in enumerate(keys[1:])
    ]
    rows += hubs
    leaves_per_hub = (fan - width) // width
    for hub in hubs:
        rows += [
            Node(id=uuid.uuid7(), map=target, parent_id=hub.pk, position=key, text="leaf")
            for key in ordering.spread(leaves_per_hub)
        ]
    rows += [
        Node(id=uuid.uuid7(), map=target, parent_id=hubs[0].pk, position=f"z{i:04d}1", text="x")
        for i in range(fan - width - leaves_per_hub * width)
    ]
    Node.objects.bulk_create(rows, batch_size=2_000)
    Link.objects.bulk_create(
        Link(id=uuid.uuid7(), map=target, source_id=hubs[i].pk, target_id=hubs[i + 1].pk)
        for i in range(width - 1)
    )
    return target


def test_a_10000_node_map_with_a_depth_256_chain_exports(
    api_client: APIClient,
    maps_world: MapWorld,
    django_assert_max_num_queries: DjangoAssertNumQueries,
) -> None:
    big = _bulk_tree(maps_world.workspace, maps_world.owner, depth=256, width=50, total=10_000)
    assert Node.objects.filter(map=big).count() == 10_000

    with django_assert_max_num_queries(25):
        markdown = _export(api_client, big, maps_world.owner, "markdown").body.decode()
    document = json.loads(_export(api_client, big, maps_world.owner, "json").body)

    lines = markdown.splitlines()
    assert len(lines) == 10_002
    assert max(len(line) - len(line.lstrip(" ")) for line in lines) == 2 * 255
    assert markdown.count("→") == 49
    assert len(document["nodes"]) == 10_000
    assert len(document["links"]) == 49


def test_the_first_parser_is_used_for_bodies() -> None:
    negotiation = views.FirstRendererNegotiation()

    assert negotiation.select_parser(None, []) is None  # type: ignore[arg-type]
    sentinel = object()
    assert negotiation.select_parser(None, [sentinel]) is sentinel  # type: ignore[arg-type, list-item]


@pytest.mark.parametrize(
    ("error", "status", "reason"),
    [
        (locking.ResourceBusy(), 503, "SERVICE_UNAVAILABLE"),
        (limits.LimitExceeded(limits.MAX_TREE_DEPTH, 256), 409, "LIMIT_EXCEEDED"),
    ],
)
def test_read_failures_become_problem_responses(  # noqa: PLR0913, PLR0917 - parametrized
    api_client: APIClient,
    maps_world: MapWorld,
    monkeypatch: pytest.MonkeyPatch,
    error: Exception,
    status: int,
    reason: str,
) -> None:
    def failing(map_id: uuid.UUID) -> None:
        del map_id
        raise error

    monkeypatch.setattr(map_selectors, "snapshot", failing)

    response = api_client.get(_url(maps_world.plan), **auth(maps_world.owner))

    assert response.status_code == status
    assert response["Content-Type"] == "application/problem+json"
    assert response.json()["reason"] == reason


def test_exports_are_throttled_per_user(
    api_client: APIClient, maps_world: MapWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    rates = {**ExportThrottle.THROTTLE_RATES, "map_export": "2/1m"}
    monkeypatch.setattr(ExportThrottle, "THROTTLE_RATES", rates)
    url = _url(maps_world.plan)

    statuses = [api_client.get(url, **auth(maps_world.viewer)).status_code for _ in range(3)]
    limited = api_client.get(_url(maps_world.plan, "?kind=json"), **auth(maps_world.viewer))
    theirs = api_client.get(url, **auth(maps_world.editor))

    assert statuses == [200, 200, 429]
    assert limited.status_code == 429
    assert limited.json()["reason"] == "RATE_LIMITED"
    assert limited["Content-Type"] == "application/problem+json"
    assert "Retry-After" in limited
    assert theirs.status_code == 200


def test_the_default_export_rate() -> None:
    rates = settings.REST_FRAMEWORK["DEFAULT_THROTTLE_RATES"]
    assert isinstance(rates, dict)

    assert ExportThrottle().parse_rate(rates["map_export"]) == (60, 600)
