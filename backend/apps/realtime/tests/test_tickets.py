"""``POST /api/v1/realtime/tickets/`` and the ticket store."""

from __future__ import annotations

import json
import uuid
from typing import TYPE_CHECKING

import pytest
import redis
from django.utils import timezone

from apps.accounts.sessions import create_session
from apps.accounts.tests.factories import UserFactory
from apps.maps.models import Map
from apps.maps.tests.factories import make_map
from apps.realtime import store, tickets
from apps.realtime.schemas import IssuedTicket
from apps.realtime.throttles import TicketThrottle
from apps.workspaces.models import Role
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory
from apps.workspaces.tests.helpers import auth

if TYPE_CHECKING:
    from rest_framework.test import APIClient

    from apps.accounts.models import User

URL = "/api/v1/realtime/tickets/"


@pytest.fixture
def board(db: None) -> tuple[Map, dict[str, User]]:  # noqa: ARG001
    owner = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)
    users = {
        "owner": owner,
        "editor": MembershipFactory.create(workspace=workspace, role=Role.EDITOR).user,
        "viewer": MembershipFactory.create(workspace=workspace, role=Role.VIEWER).user,
        "outsider": UserFactory.create(),
    }
    return make_map(workspace, created_by=owner, title="Board"), users


@pytest.mark.parametrize("member", ["owner", "editor", "viewer"])
def test_every_member_gets_a_ticket_bound_to_user_session_and_map(
    api_client: APIClient, board: tuple[Map, dict[str, User]], member: str
) -> None:
    target, users = board
    issued = create_session(users[member])

    response = api_client.post(
        URL, {"map_id": str(target.pk)}, HTTP_AUTHORIZATION=f"Bearer {issued.access}"
    )

    assert response.status_code == 201, response.content
    assert response["Cache-Control"] == "no-store, private"
    body = IssuedTicket.model_validate_json(response.content)
    assert body.expires_in == 30
    assert tickets.consume(body.ticket) == tickets.TicketClaims(
        user_id=users[member].pk, session_id=issued.session_id, map_id=target.pk
    )
    assert tickets.consume(body.ticket) is None


def test_only_the_ticket_hash_is_stored_and_it_expires(
    api_client: APIClient, board: tuple[Map, dict[str, User]]
) -> None:
    target, users = board

    ticket = api_client.post(URL, {"map_id": str(target.pk)}, **auth(users["editor"])).json()[
        "ticket"
    ]

    client = store.client()
    keys = [key.decode() for key in client.scan_iter(match=f"{store.PREFIX}ticket:*")]
    assert keys == [tickets.ticket_key(ticket)]
    assert ticket not in keys[0]
    stored = client.get(keys[0])
    assert isinstance(stored, bytes)
    assert ticket.encode() not in stored
    assert 0 < client.ttl(keys[0]) <= 30


def test_outsiders_and_unknown_maps_get_404(
    api_client: APIClient, board: tuple[Map, dict[str, User]]
) -> None:
    target, users = board

    outsider = api_client.post(URL, {"map_id": str(target.pk)}, **auth(users["outsider"]))
    unknown = api_client.post(URL, {"map_id": str(uuid.uuid4())}, **auth(users["editor"]))

    assert (outsider.status_code, unknown.status_code) == (404, 404)
    assert outsider.json()["reason"] == unknown.json()["reason"] == "NOT_FOUND"
    assert list(store.client().scan_iter(match=f"{store.PREFIX}ticket:*")) == []


def test_archived_maps_get_no_ticket(
    api_client: APIClient, board: tuple[Map, dict[str, User]]
) -> None:
    target, users = board
    Map.objects.filter(pk=target.pk).update(archived_at=timezone.now())

    response = api_client.post(URL, {"map_id": str(target.pk)}, **auth(users["owner"]))

    assert response.status_code == 409
    assert response.json()["reason"] == "MAP_ARCHIVED"


@pytest.mark.parametrize(
    "body",
    [{}, {"map_id": "nope"}, {"map_id": 5}, {"map_id": str(uuid.uuid4()), "extra": 1}],
    ids=["missing", "malformed", "number", "extra"],
)
def test_invalid_bodies_are_422(
    api_client: APIClient, board: tuple[Map, dict[str, User]], body: dict[str, object]
) -> None:
    _, users = board

    response = api_client.post(URL, body, **auth(users["editor"]))

    assert response.status_code == 422
    assert response.json()["reason"] == "INVALID_PAYLOAD"


def test_anonymous_callers_get_401(
    api_client: APIClient, board: tuple[Map, dict[str, User]]
) -> None:
    target, _ = board

    response = api_client.post(URL, {"map_id": str(target.pk)})

    assert response.status_code == 401


def test_tickets_are_throttled_per_user(
    api_client: APIClient, board: tuple[Map, dict[str, User]], monkeypatch: pytest.MonkeyPatch
) -> None:
    target, users = board
    rates = {**TicketThrottle.THROTTLE_RATES, "realtime_ticket": "2/1m"}
    monkeypatch.setattr(TicketThrottle, "THROTTLE_RATES", rates)
    headers = auth(users["editor"])

    statuses = [
        api_client.post(URL, {"map_id": str(target.pk)}, **headers).status_code for _ in range(3)
    ]

    assert statuses == [201, 201, 429]


def test_without_redis_issuing_fails_closed(
    api_client: APIClient, board: tuple[Map, dict[str, User]], monkeypatch: pytest.MonkeyPatch
) -> None:
    target, users = board

    def fail(*_: object, **__: object) -> None:
        raise redis.ConnectionError

    headers = auth(users["editor"])
    monkeypatch.setattr(store.client(), "set", fail)
    response = api_client.post(URL, {"map_id": str(target.pk)}, **headers)

    assert response.status_code == 503
    assert response.json()["reason"] == "SERVICE_UNAVAILABLE"


# ---------------------------------------------------------------- the store


def test_consume_rejects_malformed_and_corrupted_tickets(db: None) -> None:  # noqa: ARG001
    raw = "B" * 43
    store.client().set(tickets.ticket_key(raw), b"not json", ex=30)
    other = "C" * 43
    store.client().set(tickets.ticket_key(other), json.dumps({"user_id": "x"}), ex=30)

    assert tickets.consume(None) is None
    assert tickets.consume("short") is None
    assert tickets.consume("D" * 43) is None
    assert tickets.consume(raw) is None
    assert tickets.consume(other) is None


def test_consume_without_redis_fails_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    def fail(*_: object, **__: object) -> None:
        raise redis.ConnectionError

    monkeypatch.setattr(store.client(), "getdel", fail)

    with pytest.raises(store.RealtimeUnavailable):
        tickets.consume("E" * 43)
