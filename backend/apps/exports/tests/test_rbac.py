"""Role/action matrix of the export endpoint, archived maps and other tenants.

Every member may export (any kind); non-members and other tenants get a bare
404 that reveals nothing, anonymous callers 401. Exports never write.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from apps.maps.tests.helpers import PROBLEM_KEYS, db_state
from apps.workspaces.tests.helpers import auth

if TYPE_CHECKING:
    from rest_framework.test import APIClient

    from apps.maps.tests.conftest import MapWorld

ROLES = ("owner", "editor", "viewer", "non_member", "anonymous")
MEMBERS = {"owner": 200, "editor": 200, "viewer": 200, "non_member": 404, "anonymous": 401}
FOREIGN = {"owner": 404, "editor": 404, "viewer": 404, "non_member": 200, "anonymous": 401}
TARGETS = {"plan": MEMBERS, "old": MEMBERS, "foreign": FOREIGN}


@pytest.mark.parametrize("role", ROLES)
@pytest.mark.parametrize("target", sorted(TARGETS))
@pytest.mark.parametrize("kind", ["markdown", "json", "pdf"])
def test_export_matrix(
    api_client: APIClient, maps_world: MapWorld, role: str, target: str, kind: str
) -> None:
    actor = maps_world.actor(role)
    credentials = auth(actor) if actor is not None else {}
    exported = getattr(maps_world, target)
    before = db_state()

    response = api_client.get(f"/api/v1/maps/{exported.pk}/export/?kind={kind}", **credentials)

    expected = TARGETS[target][role]
    if expected == 200 and kind == "pdf":
        expected = 422
    assert response.status_code == expected, response.content
    assert db_state() == before
    if expected == 200:
        assert response["Cache-Control"] == "no-store, private"
        assert response["Content-Disposition"].startswith("attachment; ")
        return
    assert response["Content-Type"] == "application/problem+json"
    if expected == 422:
        return
    assert set(response.json()) == PROBLEM_KEYS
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


@pytest.mark.parametrize("method", ["post", "put", "patch", "delete"])
def test_export_is_read_only(api_client: APIClient, maps_world: MapWorld, method: str) -> None:
    before = db_state()

    response = getattr(api_client, method)(
        f"/api/v1/maps/{maps_world.plan.pk}/export/?kind=json", **auth(maps_world.owner)
    )

    assert response.status_code == 405
    assert db_state() == before


def test_a_removed_member_cannot_export(api_client: APIClient, maps_world: MapWorld) -> None:
    maps_world.workspace.memberships.filter(user=maps_world.editor).delete()

    response = api_client.get(
        f"/api/v1/maps/{maps_world.plan.pk}/export/?kind=json", **auth(maps_world.editor)
    )

    assert response.status_code == 404
