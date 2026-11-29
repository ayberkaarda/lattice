"""The operation log, submission endpoint, idempotency and throttling over REST."""

from __future__ import annotations

import re
import uuid
from datetime import datetime
from typing import TYPE_CHECKING, Any

import pytest
from django.utils import timezone

from apps.maps.models import Node
from apps.operations.models import Operation
from apps.operations.schemas import OPERATION_ADAPTER, TIMESTAMP_PATTERN, format_timestamp
from apps.operations.selectors import CATCH_UP_LIMIT
from apps.operations.tests.helpers import create_node, new_id
from apps.operations.throttles import OperationThrottle
from apps.workspaces.tests.helpers import auth

if TYPE_CHECKING:
    from rest_framework.test import APIClient

    from apps.operations.tests.conftest import OpsWorld


def _url(world: OpsWorld, query: str = "") -> str:
    return f"/api/v1/maps/{world.map.pk}/operations/{query}"


def _create_body(world: OpsWorld, **identity: Any) -> dict[str, Any]:  # noqa: ANN401
    return {
        "client_id": str(identity.get("client_id", uuid.uuid4())),
        "client_seq": identity.get("client_seq", 1),
        "kind": "node.create",
        "payload": {
            "node_id": new_id(),
            "parent_id": str(world.root.pk),
            "after_id": None,
            "text": "hello",
            "style": {"color": "#00ff00"},
        },
    }


@pytest.fixture(autouse=True)
def _generous_throttle(monkeypatch: pytest.MonkeyPatch) -> None:
    """Lift the rate for tests that submit many operations (the throttle test lowers it)."""
    rates = {**OperationThrottle.THROTTLE_RATES, "operations": "100000/1s"}
    monkeypatch.setattr(OperationThrottle, "THROTTLE_RATES", rates)


def test_submit_returns_the_canonical_operation(api_client: APIClient, ops_world: OpsWorld) -> None:
    body = _create_body(ops_world)

    response = api_client.post(_url(ops_world), body, **auth(ops_world.editor))

    assert response.status_code == 201, response.content
    assert response["Cache-Control"] == "no-store, private"
    operation = response.json()
    OPERATION_ADAPTER.validate_python(operation)
    assert operation["seq"] == 1
    assert operation["actor_id"] == str(ops_world.editor.pk)
    assert (operation["client_id"], operation["client_seq"]) == (body["client_id"], 1)
    assert operation["payload"] == body["payload"]
    assert operation["result"]["node"]["position"]
    assert "inverse" not in operation
    assert "preimage" not in operation


def test_canonical_operations_carry_the_commit_time(
    api_client: APIClient, ops_world: OpsWorld
) -> None:
    before = timezone.now()
    body = _create_body(ops_world)

    submitted = api_client.post(_url(ops_world), body, **auth(ops_world.editor)).json()
    replayed = api_client.post(_url(ops_world), body, **auth(ops_world.editor)).json()
    listed = api_client.get(_url(ops_world, "?since=0"), **auth(ops_world.viewer)).json()

    stored = Operation.objects.get(map_id=ops_world.map.pk, seq=1).created_at
    assert submitted["created_at"] == format_timestamp(stored)
    assert re.fullmatch(TIMESTAMP_PATTERN, submitted["created_at"])
    assert before <= datetime.fromisoformat(submitted["created_at"]) <= timezone.now()
    # Replays, catch-up and history all serve the time of the original commit.
    assert replayed["created_at"] == submitted["created_at"]
    assert listed["results"][0]["created_at"] == submitted["created_at"]


def test_resubmission_is_answered_from_the_log(api_client: APIClient, ops_world: OpsWorld) -> None:
    body = _create_body(ops_world)
    first = api_client.post(_url(ops_world), body, **auth(ops_world.editor))

    again = api_client.post(_url(ops_world), body, **auth(ops_world.editor))
    changed = body | {"payload": body["payload"] | {"text": "different"}}
    mismatch = api_client.post(_url(ops_world), changed, **auth(ops_world.editor))
    # The identity is per actor: another member may reuse it.
    theirs = api_client.post(
        _url(ops_world),
        _create_body(ops_world, client_id=body["client_id"]),
        **auth(ops_world.other),
    )

    assert again.status_code == 200
    assert again.json() == first.json()
    assert mismatch.status_code == 409
    assert mismatch.json()["reason"] == "IDEMPOTENCY_MISMATCH"
    assert theirs.status_code == 201
    assert Operation.objects.filter(map=ops_world.map).count() == 2


def test_resubmission_after_archiving_still_returns_the_stored_operation(
    api_client: APIClient, ops_world: OpsWorld
) -> None:
    body = _create_body(ops_world)
    first = api_client.post(_url(ops_world), body, **auth(ops_world.editor))
    ops_world.map.archived_at = timezone.now()
    ops_world.map.save(update_fields=["archived_at"])

    again = api_client.post(_url(ops_world), body, **auth(ops_world.editor))
    fresh = api_client.post(
        _url(ops_world), _create_body(ops_world, client_seq=2), **auth(ops_world.editor)
    )

    assert (again.status_code, again.json()) == (200, first.json())
    assert fresh.status_code == 409
    assert fresh.json()["reason"] == "MAP_ARCHIVED"


@pytest.mark.parametrize(
    ("body", "fields"),
    [
        ({"client_id": "x", "client_seq": 1, "kind": "node.create", "payload": {}}, {"client_id"}),
        (
            {"client_id": str(uuid.uuid4()), "client_seq": 1, "kind": "node.boom", "payload": {}},
            {"kind"},
        ),
        (
            {
                "client_id": str(uuid.uuid4()),
                "client_seq": 1,
                "kind": "node.restore",
                "payload": {"node_id": str(uuid.uuid4()), "deleted_by_seq": 1},
            },
            {"kind"},
        ),
        (
            {
                "client_id": str(uuid.uuid4()),
                "client_seq": 1,
                "kind": "node.update_text",
                "payload": {"node_id": str(uuid.uuid4()), "text": "x", "prev_version": "1"},
            },
            {"payload.prev_version"},
        ),
        ([1, 2, 3], {"non_field_errors"}),
    ],
)
def test_invalid_bodies_are_422(
    api_client: APIClient,
    ops_world: OpsWorld,
    body: Any,  # noqa: ANN401
    fields: set[str],
) -> None:
    response = api_client.post(_url(ops_world), body, format="json", **auth(ops_world.editor))

    assert response.status_code == 422, response.content
    problem = response.json()
    assert problem["reason"] == "INVALID_PAYLOAD"
    assert fields <= set(problem["errors"])
    assert not Operation.objects.exists()


def test_domain_rejections_are_problem_details(api_client: APIClient, ops_world: OpsWorld) -> None:
    created = create_node(ops_world.map, ops_world.editor, ops_world.root, "now")
    node_id = created["result"]["node"]["id"]
    body = {
        "client_id": str(uuid.uuid4()),
        "client_seq": 1,
        "kind": "node.update_text",
        "payload": {"node_id": node_id, "text": "late", "prev_version": 5},
    }

    response = api_client.post(_url(ops_world), body, **auth(ops_world.editor))

    assert response.status_code == 409
    assert response["Content-Type"] == "application/problem+json"
    problem = response.json()
    assert problem["reason"] == "VERSION_CONFLICT"
    assert problem["current"]["id"] == node_id
    assert problem["current"]["text"] == "now"


# ---------------------------------------------------------------- reading the log


@pytest.fixture
def logged(ops_world: OpsWorld) -> list[dict[str, Any]]:
    return [create_node(ops_world.map, ops_world.editor, ops_world.root, str(i)) for i in range(7)]


def test_catch_up_pages_ascending(
    api_client: APIClient, ops_world: OpsWorld, logged: list[dict[str, Any]]
) -> None:
    first = api_client.get(_url(ops_world, "?since=2&page_size=3"), **auth(ops_world.viewer))

    assert first.status_code == 200
    page = first.json()
    assert [op["seq"] for op in page["results"]] == [3, 4, 5]
    assert page["results"][0] == logged[2]
    assert "since=5" in page["next"]
    second = api_client.get(page["next"], **auth(ops_world.viewer)).json()
    assert [op["seq"] for op in second["results"]] == [6, 7]
    assert second["next"] is None
    assert api_client.get(_url(ops_world, "?since=7"), **auth(ops_world.viewer)).json() == {
        "next": None,
        "results": [],
    }
    for op in page["results"]:
        OPERATION_ADAPTER.validate_python(op)


def test_history_pages_newest_first(
    api_client: APIClient, ops_world: OpsWorld, logged: list[dict[str, Any]]
) -> None:
    del logged
    first = api_client.get(
        _url(ops_world, "?before=8&page_size=4"), **auth(ops_world.viewer)
    ).json()

    assert [op["seq"] for op in first["results"]] == [7, 6, 5, 4]
    second = api_client.get(first["next"], **auth(ops_world.viewer)).json()
    assert [op["seq"] for op in second["results"]] == [3, 2, 1]
    assert second["next"] is None


def test_catch_up_from_too_far_behind_is_stale(api_client: APIClient, ops_world: OpsWorld) -> None:
    ops_world.map.version = CATCH_UP_LIMIT + 5
    ops_world.map.save(update_fields=["version"])

    stale = api_client.get(_url(ops_world, "?since=4"), **auth(ops_world.viewer))
    edge = api_client.get(_url(ops_world, "?since=5"), **auth(ops_world.viewer))

    assert stale.status_code == 410
    assert stale.json()["reason"] == "STALE_MAP"
    assert edge.status_code == 200


@pytest.mark.parametrize(
    "query",
    [
        "",
        "?since=1&before=3",
        "?since=-1",
        "?since=x",
        "?before=0",
        "?since=1&page_size=0",
        "?since=1&page_size=501",
    ],
)
def test_log_queries_are_validated(api_client: APIClient, ops_world: OpsWorld, query: str) -> None:
    response = api_client.get(_url(ops_world, query), **auth(ops_world.viewer))

    assert response.status_code == 422
    assert response.json()["reason"] == "INVALID_PAYLOAD"


# ---------------------------------------------------------------- throttling


def test_submissions_are_throttled_per_user(
    api_client: APIClient, ops_world: OpsWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    rates = {**OperationThrottle.THROTTLE_RATES, "operations": "2/1m"}
    monkeypatch.setattr(OperationThrottle, "THROTTLE_RATES", rates)
    statuses = [
        api_client.post(
            _url(ops_world), _create_body(ops_world, client_seq=i), **auth(ops_world.editor)
        ).status_code
        for i in range(1, 4)
    ]
    undo = api_client.post(
        f"/api/v1/maps/{ops_world.map.pk}/undo/",
        {"client_id": str(uuid.uuid4()), "client_seq": 9, "expected_target_seq": 2},
        **auth(ops_world.editor),
    )
    reads = api_client.get(_url(ops_world, "?since=0"), **auth(ops_world.editor))
    theirs = api_client.post(_url(ops_world), _create_body(ops_world), **auth(ops_world.other))

    assert statuses == [201, 201, 429]
    assert undo.status_code == 429
    assert undo.json()["reason"] == "RATE_LIMITED"
    assert reads.status_code == 200
    assert theirs.status_code == 201
    assert Node.objects.filter(map=ops_world.map).count() == 4
