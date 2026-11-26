"""Role/action matrix for every map endpoint, archived maps and other tenants.

Every role x endpoint x method gets an exact status. Denied requests
(including conflicts) leave the database unchanged and return a bare
Problem Details document that reveals nothing about the map or workspace.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import pytest

from apps.maps.models import NodeViewState
from apps.maps.tests.helpers import PROBLEM_KEYS, db_state
from apps.workspaces.tests.helpers import auth

if TYPE_CHECKING:
    from rest_framework.test import APIClient

    from apps.maps.tests.conftest import MapWorld

ROLES = ("owner", "editor", "viewer", "non_member", "anonymous")


@dataclass(frozen=True)
class Case:
    """One endpoint and method with the expected status per role.

    ``url`` may contain ``{plan}``, ``{old}`` (archived), ``{foreign}`` (another
    workspace), ``{child}``, ``{old_root}`` and ``{foreign_root}``.
    ``changes`` says whether a success writes to the database.
    """

    name: str
    method: str
    url: str
    expected: dict[str, int]
    body: dict[str, Any] | None = None
    changes: bool = True

    def resolve(self, world: MapWorld) -> str:
        """Fill the URL template."""
        return self.url.format(
            plan=world.plan.pk,
            old=world.old.pk,
            foreign=world.foreign.pk,
            child=world.child.pk,
            old_root=world.old_root.pk,
            foreign_root=world.foreign_root.pk,
        )


def _members(status: int) -> dict[str, int]:
    return {"owner": status, "editor": status, "viewer": status, "non_member": 404} | {
        "anonymous": 401
    }


def _writers(status: int) -> dict[str, int]:
    return {"owner": status, "editor": status, "viewer": 403, "non_member": 404, "anonymous": 401}


def _owners(status: int) -> dict[str, int]:
    return {"owner": status, "editor": 403, "viewer": 403, "non_member": 404, "anonymous": 401}


def _everyone(status: int) -> dict[str, int]:
    return dict.fromkeys(("owner", "editor", "viewer", "non_member"), status) | {"anonymous": 401}


MAPS = "/api/v1/workspaces/acme/maps/"
PLAN = "/api/v1/maps/{plan}/"
OLD = "/api/v1/maps/{old}/"
FOREIGN = "/api/v1/maps/{foreign}/"

CASES = [
    Case("list maps", "get", MAPS, _members(200)),
    Case("create map", "post", MAPS, _writers(201), {"title": "New"}),
    Case("put map list", "put", MAPS, _everyone(405), {"title": "New"}),
    Case("read map", "get", PLAN, _members(200)),
    Case("rename map", "patch", PLAN, _writers(200), {"title": "Renamed"}),
    Case("delete map", "delete", PLAN, _everyone(405)),
    Case("archive map", "post", PLAN + "archive/", _owners(200)),
    Case("unarchive map", "post", OLD + "unarchive/", _owners(200)),
    Case("snapshot", "get", PLAN + "snapshot/", _members(200)),
    Case("read view state", "get", PLAN + "view-state/", _members(200)),
    Case(
        "collapse node",
        "put",
        PLAN + "view-state/nodes/{child}/",
        _members(200),
        {"collapsed": True},
    ),
    Case("clear node view", "delete", PLAN + "view-state/nodes/{child}/", _members(204)),
    # Archived maps: readable, but no changes.
    Case("read archived map", "get", OLD, _members(200)),
    Case("archived snapshot", "get", OLD + "snapshot/", _members(200)),
    Case(
        "rename archived map",
        "patch",
        OLD,
        {"owner": 409, "editor": 409, "viewer": 403, "non_member": 404, "anonymous": 401},
        {"title": "Renamed"},
    ),
    Case("archive archived map", "post", OLD + "archive/", _owners(200), changes=False),
    Case(
        "collapse on archived map",
        "put",
        OLD + "view-state/nodes/{old_root}/",
        _members(409),
        {"collapsed": True},
    ),
    Case("clear on archived map", "delete", OLD + "view-state/nodes/{old_root}/", _members(409)),
    # Another tenant's map: only its own member (the "non_member" of acme) sees it.
    Case(
        "read foreign map",
        "get",
        FOREIGN,
        {"owner": 404, "editor": 404, "viewer": 404, "non_member": 200, "anonymous": 401},
    ),
    Case(
        "foreign snapshot",
        "get",
        FOREIGN + "snapshot/",
        {"owner": 404, "editor": 404, "viewer": 404, "non_member": 200, "anonymous": 401},
    ),
    Case(
        "rename foreign map",
        "patch",
        FOREIGN,
        {"owner": 404, "editor": 404, "viewer": 404, "non_member": 200, "anonymous": 401},
        {"title": "Pwned"},
    ),
    Case(
        "archive foreign map",
        "post",
        FOREIGN + "archive/",
        {"owner": 404, "editor": 404, "viewer": 404, "non_member": 200, "anonymous": 401},
    ),
    Case(
        "foreign maps list",
        "get",
        "/api/v1/workspaces/globex/maps/",
        {"owner": 404, "editor": 404, "viewer": 404, "non_member": 200, "anonymous": 401},
    ),
    # A node of another map referenced through a map the caller may use.
    Case(
        "collapse foreign node",
        "put",
        PLAN + "view-state/nodes/{foreign_root}/",
        _everyone(404),
        {"collapsed": True},
    ),
    Case("clear foreign node", "delete", PLAN + "view-state/nodes/{foreign_root}/", _everyone(404)),
]


def _seed_view_state(world: MapWorld) -> None:
    for user in (world.owner, world.editor, world.viewer):
        NodeViewState.objects.create(user=user, map=world.plan, node=world.child, collapsed=False)


@pytest.mark.parametrize("role", ROLES)
@pytest.mark.parametrize("case", CASES, ids=lambda case: case.name)
def test_role_action_matrix(
    api_client: APIClient, maps_world: MapWorld, case: Case, role: str
) -> None:
    _seed_view_state(maps_world)
    actor = maps_world.actor(role)
    credentials = auth(actor) if actor is not None else {}
    before = db_state()

    response = getattr(api_client, case.method)(case.resolve(maps_world), case.body, **credentials)

    expected = case.expected[role]
    assert response.status_code == expected, response.content
    if expected >= 400:
        assert db_state() == before
        assert set(response.json()) == PROBLEM_KEYS
        assert response["Content-Type"] == "application/problem+json"
        text = response.content.decode()
        for secret in (
            maps_world.workspace.name,
            maps_world.plan.title,
            maps_world.old.title,
            maps_world.foreign.title,
            maps_world.child.text,
            str(maps_world.workspace.pk),
            str(maps_world.other.pk),
        ):
            assert secret not in text
    else:
        assert response["Cache-Control"] == "no-store, private"
        if case.method != "get" and case.changes:
            assert db_state() != before
        elif case.method == "get" or not case.changes:
            assert db_state() == before


@pytest.mark.parametrize(
    ("method", "url", "body"),
    [
        ("post", MAPS, {"title": ""}),
        ("patch", PLAN, {"title": ""}),
        ("post", PLAN + "archive/", None),
    ],
)
def test_viewer_role_is_checked_before_the_body_is_validated(
    api_client: APIClient, maps_world: MapWorld, method: str, url: str, body: dict[str, Any] | None
) -> None:
    target = url.format(plan=maps_world.plan.pk)

    response = getattr(api_client, method)(target, body, **auth(maps_world.viewer))

    assert response.status_code == 403
    assert response.json()["reason"] == "FORBIDDEN"


@pytest.mark.parametrize(
    ("method", "url", "body"),
    [
        ("post", MAPS, {"title": ""}),
        ("patch", PLAN, {"title": ""}),
        ("put", PLAN + "view-state/nodes/{child}/", {"collapsed": "x"}),
        ("get", "/api/v1/maps/not-a-uuid/", None),
        ("get", "/api/v1/maps/not-a-uuid/snapshot/", None),
    ],
)
def test_non_member_gets_404_before_validation(
    api_client: APIClient, maps_world: MapWorld, method: str, url: str, body: dict[str, Any] | None
) -> None:
    target = url.format(plan=maps_world.plan.pk, child=maps_world.child.pk)

    response = getattr(api_client, method)(target, body, **auth(maps_world.outsider))

    assert response.status_code == 404
    assert response.json()["reason"] == "NOT_FOUND"


def test_a_removed_member_loses_access_at_once(api_client: APIClient, maps_world: MapWorld) -> None:
    maps_world.workspace.memberships.filter(user=maps_world.editor).delete()

    response = api_client.get(PLAN.format(plan=maps_world.plan.pk), **auth(maps_world.editor))

    assert response.status_code == 404
