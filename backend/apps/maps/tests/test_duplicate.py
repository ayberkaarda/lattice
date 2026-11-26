"""Map duplication: a fresh copy of the live content, its limits, roles and throttle."""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING, Any

import pytest
from django.utils import timezone

from apps.maps import selectors, services
from apps.maps.models import Link, Map, Node, NodeViewState
from apps.maps.tests.factories import add_link, add_node, root_of
from apps.maps.tests.helpers import PROBLEM_KEYS, db_state, map_url
from apps.maps.throttles import DuplicateThrottle
from apps.operations.models import Operation
from apps.operations.tests.helpers import create_node, submit, undo
from apps.workspaces.models import Membership, Role
from apps.workspaces.tests.factories import MembershipFactory
from apps.workspaces.tests.helpers import auth
from common.exceptions import DomainPermissionDenied, DomainValidationError

if TYPE_CHECKING:
    from pytest_django.fixtures import Settings
    from rest_framework.test import APIClient

    from apps.accounts.models import User
    from apps.maps.tests.conftest import MapWorld


@pytest.fixture(autouse=True)
def _generous_throttle(monkeypatch: pytest.MonkeyPatch) -> None:
    """Lift the rate for tests that duplicate often (the throttle test lowers it)."""
    rates = {**DuplicateThrottle.THROTTLE_RATES, "map_duplicate": "100000/1s"}
    monkeypatch.setattr(DuplicateThrottle, "THROTTLE_RATES", rates)


def _duplicate(
    client: APIClient,
    source: Map,
    user: User,
    body: dict[str, Any] | None = None,
    expected: int = 201,
) -> Any:  # noqa: ANN401
    response = client.post(map_url(source.pk, "duplicate/"), body or {}, **auth(user))
    assert response.status_code == expected, response.content
    return response.json()


def _structure(target: Map) -> tuple[Any, ...]:
    """The live content of a map with ids replaced by tree paths (comparable across maps)."""
    nodes = list(
        Node.objects.filter(map=target, deleted_at__isnull=True).values(
            "id", "parent_id", "position", "text", "style"
        )
    )
    by_id = {node["id"]: node for node in nodes}

    def path(node_id: uuid.UUID | None) -> tuple[str, ...]:
        steps: list[str] = []
        while node_id is not None:
            steps.append(by_id[node_id]["position"])
            node_id = by_id[node_id]["parent_id"]
        return tuple(reversed(steps))

    tree = sorted((path(n["id"]), n["text"], sorted(n["style"].items())) for n in nodes)
    links = sorted(
        (path(source), path(target_id), label)
        for source, target_id, label in Link.objects.filter(
            map=target, deleted_at__isnull=True
        ).values_list("source_id", "target_id", "label")
    )
    settings = Map.objects.values_list("settings", flat=True).get(pk=target.pk)
    return tree, links, settings


def _with_tombstones_and_view_state(world: MapWorld) -> tuple[Node, Link]:
    """Add a deleted branch, a deleted link and view state to the plan."""
    now = timezone.now()
    gone = add_node(world.root, "Deleted branch", deleted_at=now, deleted_by_seq=3)
    add_node(gone, "Deleted leaf", deleted_at=now, deleted_by_seq=3)
    dead_link = add_link(world.child, world.root, label="dead", deleted_at=now, deleted_by_seq=3)
    for user in (world.owner, world.viewer):
        NodeViewState.objects.create(user=user, map=world.plan, node=world.child, collapsed=True)
    Node.objects.filter(pk=world.child.pk).update(
        style={"color": "#ff0000"}, version=4, text_seq=2, struct_seq=1, last_seq=3
    )
    Map.objects.filter(pk=world.plan.pk).update(
        version=3, settings={"layout": "radial"}, settings_seqs={"layout": 2}
    )
    return gone, dead_link


def test_duplicate_copies_the_live_content_with_fresh_ids(
    api_client: APIClient, maps_world: MapWorld
) -> None:
    world = maps_world
    _with_tombstones_and_view_state(world)
    source_ids = {
        *Node.objects.filter(map=world.plan).values_list("id", flat=True),
        *Link.objects.filter(map=world.plan).values_list("id", flat=True),
        world.plan.pk,
    }

    body = _duplicate(api_client, world.plan, world.editor)

    copy = Map.objects.get(pk=body["id"])
    assert body["title"] == "Launch plan (copy)"
    assert body["workspace"] == "acme"
    assert (body["version"], body["node_count"], body["link_count"]) == (0, 3, 1)
    assert body["created_by"] == str(world.editor.pk)
    assert body["archived_at"] is None
    assert body["settings"] == {"layout": "radial"}
    assert (copy.version, copy.settings_seqs) == (0, {})
    assert _structure(copy) == _structure(world.plan)
    # Remap completeness: not a single id is shared with the source.
    nodes = list(Node.objects.filter(map=copy))
    links = list(Link.objects.filter(map=copy))
    copied_ids = {copy.pk, *(n.pk for n in nodes), *(link.pk for link in links)}
    assert copied_ids.isdisjoint(source_ids)
    assert all(identifier.version == 7 for identifier in copied_ids)
    assert {link.source_id for link in links} | {link.target_id for link in links} <= {
        n.pk for n in nodes
    }
    assert sum(n.parent_id is None for n in nodes) == 1
    assert all(n.parent_id in {m.pk for m in nodes} for n in nodes if n.parent_id is not None)
    # Baseline: everything at version 1 with zero stamps, no tombstones, no log, no view state.
    for row in nodes:
        assert (row.version, row.created_seq, row.text_seq, row.struct_seq, row.last_seq) == (
            1,
            0,
            0,
            0,
            0,
        )
        assert (row.style_seqs, row.deleted_at, row.deleted_by_seq) == ({}, None, None)
    for copied in links:
        assert (copied.version, copied.label_seq, copied.last_seq, copied.deleted_at) == (
            1,
            0,
            0,
            None,
        )
    assert not Operation.objects.filter(map=copy).exists()
    assert not NodeViewState.objects.filter(map=copy).exists()
    # The source is untouched.
    assert NodeViewState.objects.filter(map=world.plan).count() == 2


def test_the_root_keeps_its_own_text(api_client: APIClient, maps_world: MapWorld) -> None:
    Node.objects.filter(pk=maps_world.root.pk).update(text="Root text")

    body = _duplicate(api_client, maps_world.plan, maps_world.owner, {"title": "Fresh title"})

    assert body["title"] == "Fresh title"
    assert root_of(Map.objects.get(pk=body["id"])).text == "Root text"


def test_a_long_title_stays_within_the_limit(api_client: APIClient, maps_world: MapWorld) -> None:
    Map.objects.filter(pk=maps_world.plan.pk).update(title="x" * 200)

    body = _duplicate(api_client, maps_world.plan, maps_world.owner)

    assert body["title"] == "x" * 193 + " (copy)"


def test_archived_maps_can_be_duplicated(api_client: APIClient, maps_world: MapWorld) -> None:
    body = _duplicate(api_client, maps_world.old, maps_world.editor)

    assert body["archived_at"] is None
    assert body["title"] == "Old plan (copy)"


def test_into_another_workspace(api_client: APIClient, maps_world: MapWorld) -> None:
    world = maps_world
    MembershipFactory.create(workspace=world.other, user=world.editor, role=Role.EDITOR)

    body = _duplicate(api_client, world.plan, world.editor, {"workspace": "GLOBEX"})

    assert body["workspace"] == "globex"
    assert Map.objects.get(pk=body["id"]).workspace_id == world.other.pk


def test_operations_on_the_copy_work(api_client: APIClient, maps_world: MapWorld) -> None:
    world = maps_world
    copy = Map.objects.get(pk=_duplicate(api_client, world.plan, world.editor)["id"])
    root = root_of(copy)
    child = Node.objects.get(map=copy, parent=root)
    grandchild = Node.objects.get(map=copy, parent=child)
    link = Link.objects.get(map=copy)

    # The first operation on the copy is a subtree delete against version 0.
    deleted = submit(copy, world.editor, "node.delete", {"node_id": str(child.pk), "base_seq": 0})
    assert deleted["seq"] == 1
    assert set(
        Node.objects.filter(map=copy, deleted_at__isnull=False).values_list("id", flat=True)
    ) == {child.pk, grandchild.pk}
    assert Link.objects.get(pk=link.pk).deleted_by_seq == 1

    restored = undo(copy, world.editor, 1)
    assert restored["kind"] == "node.restore"
    assert not Node.objects.filter(map=copy, deleted_at__isnull=False).exists()
    assert Link.objects.get(pk=link.pk).deleted_at is None

    created = create_node(copy, world.owner, child, "added", after=grandchild)
    text = submit(
        copy,
        world.owner,
        "node.update_text",
        {"node_id": str(grandchild.pk), "text": "edited", "prev_version": 3},
    )
    assert (created["seq"], text["seq"]) == (3, 4)
    assert Map.objects.get(pk=copy.pk).version == 4
    # The source never saw any of it.
    assert Map.objects.get(pk=world.plan.pk).version == 0
    assert not Operation.objects.filter(map=world.plan).exists()


@pytest.mark.parametrize(
    ("limit", "maximum"),
    [
        ("MAX_NODES_PER_MAP", 2),
        ("MAX_LINKS_PER_MAP", 0),
        ("MAX_TREE_DEPTH", 2),
    ],
)
def test_limits_are_enforced(
    api_client: APIClient,
    maps_world: MapWorld,
    settings: Settings,
    limit: str,
    maximum: int,
) -> None:
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, limit: maximum}
    before = db_state()

    body = _duplicate(api_client, maps_world.plan, maps_world.owner, expected=409)

    assert (body["reason"], body["limit"], body["maximum"]) == ("LIMIT_EXCEEDED", limit, maximum)
    assert db_state() == before


def test_limits_count_only_live_rows(
    api_client: APIClient, maps_world: MapWorld, settings: Settings
) -> None:
    _with_tombstones_and_view_state(maps_world)
    settings.LATTICE_LIMITS = {
        **settings.LATTICE_LIMITS,
        "MAX_NODES_PER_MAP": 3,
        "MAX_LINKS_PER_MAP": 1,
        "MAX_TREE_DEPTH": 3,
    }

    _duplicate(api_client, maps_world.plan, maps_world.owner)


def test_the_maps_limit_counts_archived_maps(
    api_client: APIClient, maps_world: MapWorld, settings: Settings
) -> None:
    # acme holds "plan" and the archived "old".
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_MAPS_PER_WORKSPACE": 2}
    before = db_state()

    body = _duplicate(api_client, maps_world.plan, maps_world.owner, expected=409)

    assert (body["limit"], body["maximum"]) == ("MAX_MAPS_PER_WORKSPACE", 2)
    assert db_state() == before


def test_duplicates_are_throttled_per_user(
    api_client: APIClient, maps_world: MapWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    rates = {**DuplicateThrottle.THROTTLE_RATES, "map_duplicate": "2/1h"}
    monkeypatch.setattr(DuplicateThrottle, "THROTTLE_RATES", rates)
    url = map_url(maps_world.plan.pk, "duplicate/")

    statuses = [api_client.post(url, {}, **auth(maps_world.editor)).status_code for _ in range(3)]
    theirs = api_client.post(url, {}, **auth(maps_world.owner))
    limited = api_client.post(url, {}, **auth(maps_world.editor))

    assert statuses == [201, 201, 429]
    assert limited.json()["reason"] == "RATE_LIMITED"
    assert "Retry-After" in limited
    assert theirs.status_code == 201
    assert Map.objects.filter(workspace=maps_world.workspace).count() == 5


@pytest.mark.parametrize(
    "body",
    [
        {"title": ""},
        {"title": "   "},
        {"title": "bad\x00title"},
        {"title": "x" * 201},
        {"workspace": ""},
        {"workspace": "x" * 61},
    ],
)
def test_the_body_is_validated(api_client: APIClient, maps_world: MapWorld, body: Any) -> None:  # noqa: ANN401
    before = db_state()

    problem = _duplicate(api_client, maps_world.plan, maps_world.owner, body, expected=422)

    assert problem["reason"] == "INVALID_PAYLOAD"
    assert db_state() == before


def test_unknown_fields_are_ignored(api_client: APIClient, maps_world: MapWorld) -> None:
    body = _duplicate(
        api_client, maps_world.plan, maps_world.owner, {"version": 99, "id": str(uuid.uuid7())}
    )

    assert body["version"] == 0


# ---------------------------------------------------------------- authorization


def test_viewers_are_refused_before_the_body_is_validated(
    api_client: APIClient, maps_world: MapWorld
) -> None:
    problem = _duplicate(
        api_client, maps_world.plan, maps_world.viewer, {"title": ""}, expected=403
    )

    assert problem["reason"] == "FORBIDDEN"


@pytest.mark.parametrize(("role", "expected"), [(None, 404), (Role.VIEWER, 403)])
def test_the_destination_needs_write_access(
    api_client: APIClient, maps_world: MapWorld, role: Role | None, expected: int
) -> None:
    world = maps_world
    if role is not None:
        MembershipFactory.create(workspace=world.other, user=world.editor, role=role)
    before = db_state()

    problem = _duplicate(api_client, world.plan, world.editor, {"workspace": "globex"}, expected)

    assert db_state() == before
    assert set(problem) == PROBLEM_KEYS
    assert "Globex" not in str(problem)


def test_an_unknown_destination_is_not_found(api_client: APIClient, maps_world: MapWorld) -> None:
    problem = _duplicate(
        api_client, maps_world.plan, maps_world.owner, {"workspace": "nowhere"}, expected=404
    )

    assert problem["reason"] == "NOT_FOUND"


def test_the_source_role_is_checked_again_when_writing(
    maps_world: MapWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A demotion in the source workspace between the read and the write is honoured."""
    world = maps_world
    MembershipFactory.create(workspace=world.other, user=world.editor, role=Role.OWNER)
    original = selectors.snapshot

    def demoted_meanwhile(map_id: uuid.UUID) -> selectors.Snapshot:
        result = original(map_id)
        Membership.objects.filter(workspace=world.workspace, user=world.editor).update(
            role=Role.VIEWER
        )
        return result

    monkeypatch.setattr(selectors, "snapshot", demoted_meanwhile)
    before = Map.objects.count()

    with pytest.raises(DomainPermissionDenied):
        services.duplicate_map(
            map_id=world.plan.pk, actor=world.editor, workspace_id=world.other.pk
        )

    assert Map.objects.count() == before


def test_content_without_a_single_root_is_refused(maps_world: MapWorld) -> None:
    two_roots: list[dict[str, Any]] = [
        {"id": uuid.uuid7(), "parent_id": None, "position": "V", "text": "a", "style": {}},
        {"id": uuid.uuid7(), "parent_id": None, "position": "W", "text": "b", "style": {}},
    ]
    for nodes in ([], two_roots):
        with pytest.raises(DomainValidationError):
            services.create_map_from_content(
                workspace_id=maps_world.workspace.pk,
                actor=maps_world.owner,
                title="Broken",
                content=services.MapContent(settings={}, nodes=nodes),
            )


def test_content_rows_outside_the_tree_are_not_written(maps_world: MapWorld) -> None:
    root_id, orphan_id = uuid.uuid7(), uuid.uuid7()
    created = services.create_map_from_content(
        workspace_id=maps_world.workspace.pk,
        actor=maps_world.owner,
        title="Pruned",
        content=services.MapContent(
            settings={},
            nodes=[
                {"id": root_id, "parent_id": None, "position": "V", "text": "r", "style": {}},
                {
                    "id": orphan_id,
                    "parent_id": uuid.uuid7(),
                    "position": "V",
                    "text": "o",
                    "style": {},
                },
            ],
            links=[{"source_id": root_id, "target_id": orphan_id, "label": None}],
        ),
    )

    assert list(Node.objects.filter(map=created).values_list("text", flat=True)) == ["r"]
    assert not Link.objects.filter(map=created).exists()


# ---------------------------------------------------------------- role/action matrix

ROLES = ("owner", "editor", "viewer", "non_member", "anonymous")
WRITERS = {"owner": 201, "editor": 201, "viewer": 403, "non_member": 404, "anonymous": 401}
FOREIGN_ONLY = {"owner": 404, "editor": 404, "viewer": 404, "non_member": 201, "anonymous": 401}
MATRIX = [
    ("plan", {}, WRITERS),
    ("old", {}, WRITERS),
    ("foreign", {}, FOREIGN_ONLY),
    # Cross-tenant destinations: the source is fine, the destination is not.
    (
        "plan",
        {"workspace": "globex"},
        {"owner": 404, "editor": 404, "viewer": 403, "non_member": 404, "anonymous": 401},
    ),
    ("foreign", {"workspace": "acme"}, dict.fromkeys(ROLES[:4], 404) | {"anonymous": 401}),
]


@pytest.mark.parametrize("role", ROLES)
@pytest.mark.parametrize(
    ("source", "body", "expected"), MATRIX, ids=lambda value: str(value) if value else "-"
)
def test_duplicate_matrix(  # noqa: PLR0913, PLR0917 - matrix axes
    api_client: APIClient,
    maps_world: MapWorld,
    role: str,
    source: str,
    body: dict[str, str],
    expected: dict[str, int],
) -> None:
    actor = maps_world.actor(role)
    credentials = auth(actor) if actor is not None else {}
    before = db_state()

    response = api_client.post(
        map_url(getattr(maps_world, source).pk, "duplicate/"), body, **credentials
    )

    assert response.status_code == expected[role], response.content
    if expected[role] == 201:
        assert db_state() != before
        assert response["Cache-Control"] == "no-store, private"
        return
    assert db_state() == before
    assert set(response.json()) == PROBLEM_KEYS
    text = response.content.decode()
    for secret in (
        maps_world.workspace.name,
        maps_world.other.name,
        maps_world.plan.title,
        maps_world.foreign.title,
        maps_world.child.text,
        str(maps_world.workspace.pk),
        str(maps_world.other.pk),
    ):
        assert secret not in text


@pytest.mark.parametrize("method", ["get", "put", "patch", "delete"])
def test_only_post_is_allowed(api_client: APIClient, maps_world: MapWorld, method: str) -> None:
    response = getattr(api_client, method)(
        map_url(maps_world.plan.pk, "duplicate/"), **auth(maps_world.owner)
    )

    assert response.status_code == 405
