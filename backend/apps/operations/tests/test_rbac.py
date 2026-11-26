"""Role/action matrix of the operation endpoints, archived maps and other tenants.

Every role x endpoint gets an exact status. Denied requests (including
conflicts) leave the database unchanged and return a bare Problem Details
document that reveals nothing about the map or workspace.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import pytest

from apps.maps.tests.helpers import PROBLEM_KEYS, db_state
from apps.operations.models import Operation
from apps.operations.tests.helpers import create_node, new_id
from apps.workspaces.tests.helpers import auth

if TYPE_CHECKING:
    from collections.abc import Callable

    from rest_framework.test import APIClient

    from apps.accounts.models import User
    from apps.maps.models import Map
    from apps.maps.tests.conftest import MapWorld

ROLES = ("owner", "editor", "viewer", "non_member", "anonymous")


def _members(status: int) -> dict[str, int]:
    return {"owner": status, "editor": status, "viewer": status, "non_member": 404} | {
        "anonymous": 401
    }


def _writers(status: int) -> dict[str, int]:
    return {"owner": status, "editor": status, "viewer": 403, "non_member": 404, "anonymous": 401}


def _everyone(status: int) -> dict[str, int]:
    return dict.fromkeys(("owner", "editor", "viewer", "non_member"), status) | {"anonymous": 401}


def _foreign(status: int) -> dict[str, int]:
    return {"owner": 404, "editor": 404, "viewer": 404, "non_member": status, "anonymous": 401}


def _archived_writers() -> dict[str, int]:
    return {"owner": 409, "editor": 409, "viewer": 403, "non_member": 404, "anonymous": 401}


@dataclass(frozen=True)
class Case:
    """One endpoint with the expected status per role.

    ``target`` picks the map (``plan``, ``old`` = archived, ``foreign`` =
    another workspace). ``body`` builds the request body for the map, its
    root and the acting user; ``prepare`` gives the actor something to undo.
    """

    name: str
    method: str
    target: str
    suffix: str
    expected: dict[str, int]
    body: Callable[[Map, Any], dict[str, Any]] | None = None
    prepare: bool = False


def _create(_target: Map, root: Any) -> dict[str, Any]:  # noqa: ANN401
    return {
        "client_id": str(uuid.uuid4()),
        "client_seq": 1,
        "kind": "node.create",
        "payload": {
            "node_id": new_id(),
            "parent_id": str(root.pk),
            "after_id": None,
            "text": "x",
            "style": {},
        },
    }


def _undo(target: Map, root: Any) -> dict[str, Any]:  # noqa: ANN401, ARG001
    return {
        "client_id": str(uuid.uuid4()),
        "client_seq": 1,
        "expected_target_seq": max(target.version, 1),
    }


def _foreign_parent(target: Map, root: Any) -> dict[str, Any]:  # noqa: ANN401
    """A create on our map that names a node of another tenant's map."""
    body = _create(target, root)
    body["payload"]["parent_id"] = "{foreign_root}"
    return body


CASES = [
    Case("catch-up", "get", "plan", "operations/?since=0", _members(200)),
    Case("history", "get", "plan", "operations/?before=9", _members(200)),
    Case("submit", "post", "plan", "operations/", _writers(201), _create),
    Case("undo", "post", "plan", "undo/", _writers(201), _undo, prepare=True),
    Case("redo without undo", "post", "plan", "redo/", _writers(404), _undo),
    Case("put operations", "put", "plan", "operations/", _everyone(405)),
    Case("delete operations", "delete", "plan", "operations/", _everyone(405)),
    Case("get undo", "get", "plan", "undo/", _everyone(405)),
    Case("archived catch-up", "get", "old", "operations/?since=0", _members(200)),
    Case("archived submit", "post", "old", "operations/", _archived_writers(), _create),
    Case("archived undo", "post", "old", "undo/", _archived_writers(), _undo),
    Case("archived redo", "post", "old", "redo/", _archived_writers(), _undo),
    Case("foreign catch-up", "get", "foreign", "operations/?since=0", _foreign(200)),
    Case("foreign submit", "post", "foreign", "operations/", _foreign(201), _create),
    Case("foreign undo", "post", "foreign", "undo/", _foreign(404), _undo),
    # A node of another tenant referenced through a map the caller may write.
    Case(
        "foreign parent",
        "post",
        "plan",
        "operations/",
        {"owner": 404, "editor": 404, "viewer": 403, "non_member": 404, "anonymous": 401},
        _foreign_parent,
    ),
]


def _map_and_root(world: MapWorld, name: str) -> tuple[Map, Any]:
    return {
        "plan": (world.plan, world.root),
        "old": (world.old, world.old_root),
        "foreign": (world.foreign, world.foreign_root),
    }[name]


def _state() -> tuple[Any, ...]:
    return (*db_state(), sorted(Operation.objects.values_list("map_id", "seq", "actor_id")))


@pytest.mark.parametrize("role", ROLES)
@pytest.mark.parametrize("case", CASES, ids=lambda case: case.name)
def test_role_action_matrix(
    api_client: APIClient, maps_world: MapWorld, case: Case, role: str
) -> None:
    actor: User | None = maps_world.actor(role)
    target, root = _map_and_root(maps_world, case.target)
    if case.prepare and case.expected[role] < 400 and actor is not None:
        create_node(target, actor, root, "to undo")
        target.refresh_from_db()
    body = None
    if case.body is not None:
        body = case.body(target, root)
        if body.get("payload", {}).get("parent_id") == "{foreign_root}":
            body["payload"]["parent_id"] = str(maps_world.foreign_root.pk)
    credentials = auth(actor) if actor is not None else {}
    before = _state()

    response = getattr(api_client, case.method)(
        f"/api/v1/maps/{target.pk}/{case.suffix}", body, format="json", **credentials
    )

    expected = case.expected[role]
    assert response.status_code == expected, response.content
    if expected >= 400:
        assert _state() == before
        assert set(response.json()) == PROBLEM_KEYS
        assert response["Content-Type"] == "application/problem+json"
        text = response.content.decode()
        for secret in (
            maps_world.workspace.name,
            maps_world.plan.title,
            maps_world.foreign.title,
            maps_world.child.text,
            maps_world.foreign_root.text,
            str(maps_world.workspace.pk),
            str(maps_world.other.pk),
        ):
            assert secret not in text
    else:
        assert response["Cache-Control"] == "no-store, private"
        assert (_state() == before) == (case.method == "get")


@pytest.mark.parametrize("suffix", ["operations/", "undo/", "redo/"])
def test_viewer_role_is_checked_before_the_body(
    api_client: APIClient, maps_world: MapWorld, suffix: str
) -> None:
    response = api_client.post(
        f"/api/v1/maps/{maps_world.plan.pk}/{suffix}", {"junk": True}, **auth(maps_world.viewer)
    )

    assert response.status_code == 403
    assert response.json()["reason"] == "FORBIDDEN"


@pytest.mark.parametrize(
    ("method", "suffix"),
    [("get", "operations/?since=0"), ("post", "operations/"), ("post", "undo/"), ("post", "redo/")],
)
def test_malformed_and_foreign_map_ids_are_404_before_validation(
    api_client: APIClient, maps_world: MapWorld, method: str, suffix: str
) -> None:
    for map_id in ("not-a-uuid", str(maps_world.foreign.pk)):
        response = getattr(api_client, method)(
            f"/api/v1/maps/{map_id}/{suffix}", {"junk": True}, **auth(maps_world.editor)
        )
        assert response.status_code == 404
        assert response.json()["reason"] == "NOT_FOUND"


def test_a_demoted_editor_is_refused_under_the_lock(maps_world: MapWorld) -> None:
    from apps.operations.tests.helpers import submit  # noqa: PLC0415
    from apps.workspaces.models import Membership, Role  # noqa: PLC0415
    from common.exceptions import DomainPermissionDenied  # noqa: PLC0415

    Membership.objects.filter(user=maps_world.editor).update(role=Role.VIEWER)

    with pytest.raises(DomainPermissionDenied):
        submit(
            maps_world.plan,
            maps_world.editor,
            "node.create",
            {
                "node_id": new_id(),
                "parent_id": str(maps_world.root.pk),
                "after_id": None,
                "text": "",
                "style": {},
            },
        )
    assert not Operation.objects.exists()
