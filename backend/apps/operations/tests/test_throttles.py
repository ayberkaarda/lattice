"""The REST operation throttle draws from the shared per-user token bucket."""

from __future__ import annotations

import asyncio
import uuid
from typing import TYPE_CHECKING, Any

import pytest
from rest_framework.test import APIRequestFactory

from apps.maps.models import Node
from apps.operations import throttles
from apps.operations.tests.helpers import new_id
from apps.operations.throttles import OperationThrottle
from apps.workspaces.tests.helpers import auth
from common.ratelimit import TokenBucketLimiter, get_limiter, operation_buckets

if TYPE_CHECKING:
    from pytest_django.fixtures import Settings
    from rest_framework.test import APIClient

    from apps.operations.tests.conftest import OpsWorld


@pytest.fixture(autouse=True)
def _small_bucket(settings: Settings) -> None:
    """Two operations of burst, refilled at one token every two seconds."""
    settings.LATTICE_RATE_LIMIT_OPERATIONS_BURST = 2
    settings.LATTICE_RATE_LIMIT_OPERATIONS_PER_SECOND = 0.5


def _url(world: OpsWorld) -> str:
    return f"/api/v1/maps/{world.map.pk}/operations/"


def _body(world: OpsWorld) -> dict[str, Any]:
    return {
        "client_id": str(uuid.uuid4()),
        "client_seq": 1,
        "kind": "node.create",
        "payload": {
            "node_id": new_id(),
            "parent_id": str(world.root.pk),
            "after_id": None,
            "text": "hello",
            "style": {},
        },
    }


def _submit(api_client: APIClient, world: OpsWorld) -> Any:  # noqa: ANN401
    return api_client.post(_url(world), _body(world), **auth(world.editor))


def test_an_empty_bucket_answers_429_with_problem_details(
    api_client: APIClient, ops_world: OpsWorld
) -> None:
    responses = [_submit(api_client, ops_world) for _ in range(3)]

    assert [response.status_code for response in responses] == [201, 201, 429]
    rejected = responses[2]
    assert rejected["Content-Type"] == "application/problem+json"
    assert rejected.json()["reason"] == "RATE_LIMITED"
    assert rejected["Retry-After"] == "2"
    assert Node.objects.filter(map=ops_world.map).count() == 3  # root and two nodes


def test_websocket_submissions_spend_the_rest_bucket(
    api_client: APIClient, ops_world: OpsWorld
) -> None:
    async def over_websocket() -> list[bool]:
        limiter = TokenBucketLimiter()
        try:
            buckets = operation_buckets(ops_world.editor.pk, "conn-1")
            return [(await limiter.atake(*buckets)).allowed for _ in range(2)]
        finally:
            await limiter.aclose()

    admitted = asyncio.run(over_websocket())
    response = _submit(api_client, ops_world)

    assert admitted == [True, True]
    assert response.status_code == 429
    assert response.json()["reason"] == "RATE_LIMITED"


def test_rest_submissions_spend_the_websocket_user_bucket(
    api_client: APIClient, ops_world: OpsWorld
) -> None:
    statuses = [_submit(api_client, ops_world).status_code for _ in range(2)]

    decision = get_limiter().take(*operation_buckets(ops_world.editor.pk, "conn-1"))
    other = get_limiter().take(*operation_buckets(ops_world.other.pk, "conn-2"))

    assert statuses == [201, 201]
    assert not decision.allowed
    assert other.allowed


def test_reads_are_not_throttled(api_client: APIClient, ops_world: OpsWorld) -> None:
    get_limiter().take(*operation_buckets(ops_world.editor.pk), cost=2)

    response = api_client.get(_url(ops_world) + "?since=0", **auth(ops_world.editor))

    assert response.status_code == 200


def test_an_unreachable_redis_answers_503(
    api_client: APIClient, ops_world: OpsWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    unreachable = TokenBucketLimiter("redis://127.0.0.1:1/0")
    monkeypatch.setattr(throttles, "get_limiter", lambda: unreachable)

    response = _submit(api_client, ops_world)
    unreachable.close()

    assert response.status_code == 503
    assert response.json()["reason"] == "SERVICE_UNAVAILABLE"
    assert Node.objects.filter(map=ops_world.map).count() == 1


def test_a_class_override_replaces_the_settings_rate(
    api_client: APIClient, ops_world: OpsWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(OperationThrottle, "THROTTLE_RATES", {"operations": "5/1m"})

    statuses = [_submit(api_client, ops_world).status_code for _ in range(6)]

    assert statuses == [201] * 5 + [429]


def test_the_settings_throttle_rates_are_ignored() -> None:
    throttle = OperationThrottle()

    assert throttle.get_rate() is None
    assert (throttle.num_requests, throttle.duration) == (None, None)


def test_anonymous_callers_are_keyed_by_address() -> None:
    request = APIRequestFactory().post("/", REMOTE_ADDR="10.1.2.3")
    request.user = type("Anonymous", (), {"is_authenticated": False})()

    assert OperationThrottle().get_cache_key(request, view=None) == "ip:10.1.2.3"  # type: ignore[arg-type]
