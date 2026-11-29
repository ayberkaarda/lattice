"""The WebSocket handshake: Origin, tickets, re-authorization, the socket limit."""

from __future__ import annotations

import asyncio
import json
import uuid
from typing import TYPE_CHECKING

import pytest
import redis
from django.utils import timezone

from apps.accounts.models import AuthSession, RevokeReason, User
from apps.maps.models import Map
from apps.realtime import sockets, store, tickets
from apps.realtime.schemas import CloseCode, HelloMessage
from apps.realtime.tests.helpers import (
    ORIGIN,
    close,
    communicator,
    expect_rejected,
    open_socket,
    receive_type,
    session_of,
    socket_path,
    ticket_for,
)
from apps.realtime.threads import in_db
from apps.workspaces.models import Membership

if TYPE_CHECKING:
    from apps.realtime.tests.conftest import RealtimeWorld

pytestmark = pytest.mark.asyncio


# ---------------------------------------------------------------- Origin


@pytest.mark.parametrize(
    "headers",
    [
        [],
        [(b"origin", b"https://evil.example")],
        [(b"origin", b"http://localhost:4201")],
        [(b"origin", b"https://localhost:4200")],
        [(b"origin", b"null")],
        [(b"origin", b"http://localhost:4200/")],
        [(b"origin", ORIGIN), (b"origin", ORIGIN)],
        [(b"origin", b"http://localhost:4200\xff")],
    ],
    ids=["missing", "foreign", "port", "scheme", "null", "path", "repeated", "not-ascii"],
)
async def test_origins_outside_the_allowlist_are_refused_before_anything_else(
    world: RealtimeWorld, headers: list[tuple[bytes, bytes]]
) -> None:
    ticket = await ticket_for(world.editor, world.map)
    socket = communicator(socket_path(world.map, ticket), origin=None, headers=headers)

    connected, _ = await socket.connect()

    assert connected is False
    # The ticket was not even looked at: it still works from an allowed origin.
    allowed = communicator(socket_path(world.map, ticket))
    assert (await allowed.connect())[0] is True
    await receive_type(allowed, "hello")
    await close(allowed)


async def test_the_allowed_origin_matches_case_insensitively(world: RealtimeWorld) -> None:
    ticket = await ticket_for(world.editor, world.map)
    socket = communicator(socket_path(world.map, ticket), origin=b"HTTP://LOCALHOST:4200")

    assert (await socket.connect())[0] is True
    await receive_type(socket, "hello")
    await close(socket)


async def test_unknown_paths_are_refused(world: RealtimeWorld) -> None:
    ticket = await ticket_for(world.editor, world.map)
    socket = communicator(f"/ws/other/{world.map.pk}/?ticket={ticket}")

    connected, _ = await socket.connect()

    assert connected is False


# ---------------------------------------------------------------- hello


async def test_hello_carries_version_role_and_presence(world: RealtimeWorld) -> None:
    await in_db(Map.objects.filter(pk=world.map.pk).update)(version=7)

    socket, hello = await open_socket(world.viewer, world.map)

    HelloMessage.model_validate_json(json.dumps(hello))
    connection = hello["connection_id"]
    assert hello == {
        "type": "hello",
        "connection_id": connection,
        "version": 7,
        "role": "viewer",
        "presence": [
            {"connection_id": connection, "user_id": str(world.viewer.pk), "state": {}},
        ],
    }
    await close(socket)


@pytest.mark.parametrize("member", ["owner", "editor", "viewer"])
async def test_every_member_role_may_connect(world: RealtimeWorld, member: str) -> None:
    socket, hello = await open_socket(getattr(world, member), world.map)

    assert hello["role"] == member
    await close(socket)


# ---------------------------------------------------------------- tickets


async def test_a_ticket_is_single_use(world: RealtimeWorld) -> None:
    ticket = await ticket_for(world.editor, world.map)
    first = communicator(socket_path(world.map, ticket))
    assert (await first.connect())[0] is True
    await receive_type(first, "hello")

    await expect_rejected(
        communicator(socket_path(world.map, ticket)), CloseCode.AUTHENTICATION_FAILED
    )
    await close(first)


async def test_an_expired_ticket_is_refused(world: RealtimeWorld) -> None:
    ticket = await ticket_for(world.editor, world.map)
    client = store.client()
    assert 0 < client.ttl(tickets.ticket_key(ticket)) <= 30
    # Expire it on the Redis clock, as 30 s would.
    client.pexpire(tickets.ticket_key(ticket), 1)
    await asyncio.sleep(0.05)

    await expect_rejected(
        communicator(socket_path(world.map, ticket)), CloseCode.AUTHENTICATION_FAILED
    )


async def test_concurrent_handshakes_with_one_ticket_admit_exactly_one(
    world: RealtimeWorld,
) -> None:
    ticket = await ticket_for(world.editor, world.map)
    racers = [communicator(socket_path(world.map, ticket)) for _ in range(8)]

    results = await asyncio.gather(*(racer.connect() for racer in racers))
    outputs = await asyncio.gather(*(racer.receive_output(3) for racer in racers))

    assert all(connected for connected, _ in results)
    hellos = [output for output in outputs if output["type"] == "websocket.send"]
    closes = [output for output in outputs if output["type"] == "websocket.close"]
    assert len(hellos) == 1
    assert len(closes) == 7
    assert {output["code"] for output in closes} == {CloseCode.AUTHENTICATION_FAILED}
    await close(*racers)


@pytest.mark.parametrize(
    "query",
    ["", "?ticket=", "?ticket=short", "?ticket=a&ticket=b", "?other=1"],
    ids=["none", "empty", "malformed", "repeated", "absent"],
)
async def test_missing_or_malformed_tickets_are_refused(world: RealtimeWorld, query: str) -> None:
    await expect_rejected(
        communicator(f"/ws/maps/{world.map.pk}/{query}"), CloseCode.AUTHENTICATION_FAILED
    )


async def test_a_ticket_only_opens_its_own_map(world: RealtimeWorld) -> None:
    other_map = await in_db(_second_map)(world)
    ticket = await ticket_for(world.editor, world.map)

    await expect_rejected(
        communicator(socket_path(other_map, ticket)), CloseCode.AUTHENTICATION_FAILED
    )


async def test_a_malformed_map_id_is_refused(world: RealtimeWorld) -> None:
    ticket = await ticket_for(world.editor, world.map)

    await expect_rejected(
        communicator(f"/ws/maps/not-a-uuid/?ticket={ticket}"), CloseCode.AUTHENTICATION_FAILED
    )


def _second_map(world: RealtimeWorld) -> Map:
    from apps.maps.tests.factories import make_map  # noqa: PLC0415

    return make_map(world.workspace, created_by=world.owner, title="Other")


# ---------------------------------------------------------------- re-authorization at connect


async def test_a_member_removed_after_the_ticket_was_issued_is_refused(
    world: RealtimeWorld,
) -> None:
    ticket = await ticket_for(world.editor, world.map)
    await in_db(Membership.objects.filter(user=world.editor).delete)()

    await expect_rejected(communicator(socket_path(world.map, ticket)), CloseCode.FORBIDDEN)


async def test_a_revoked_session_is_refused(world: RealtimeWorld) -> None:
    session = await session_of(world.editor)
    ticket = await ticket_for(world.editor, world.map, session)
    await in_db(AuthSession.objects.filter(pk=session).update)(
        revoked_at=timezone.now(), revoke_reason=RevokeReason.LOGOUT
    )

    await expect_rejected(
        communicator(socket_path(world.map, ticket)), CloseCode.AUTHENTICATION_FAILED
    )


async def test_a_deactivated_account_is_refused(world: RealtimeWorld) -> None:
    ticket = await ticket_for(world.editor, world.map)
    await in_db(User.objects.filter(pk=world.editor.pk).update)(is_active=False)

    await expect_rejected(
        communicator(socket_path(world.map, ticket)), CloseCode.AUTHENTICATION_FAILED
    )


async def test_an_archived_map_is_refused(world: RealtimeWorld) -> None:
    ticket = await ticket_for(world.editor, world.map)
    await in_db(Map.objects.filter(pk=world.map.pk).update)(archived_at=timezone.now())

    await expect_rejected(communicator(socket_path(world.map, ticket)), CloseCode.MAP_ARCHIVED)


async def test_a_ticket_of_an_outsider_never_opens_the_map(world: RealtimeWorld) -> None:
    ticket = await ticket_for(world.outsider, world.map)

    await expect_rejected(communicator(socket_path(world.map, ticket)), CloseCode.FORBIDDEN)


# ---------------------------------------------------------------- socket limit


async def test_a_user_may_hold_ten_sockets(world: RealtimeWorld) -> None:
    opened = [(await open_socket(world.editor, world.map))[0] for _ in range(10)]

    ticket = await ticket_for(world.editor, world.map)
    eleventh = communicator(socket_path(world.map, ticket))
    await expect_rejected(eleventh, CloseCode.TOO_MANY_CONNECTIONS)
    # Other users are counted separately.
    other, _ = await open_socket(world.other, world.map)

    # Closing one frees a slot.
    await opened.pop().disconnect()
    again, _ = await open_socket(world.editor, world.map)
    await close(*opened, other, again)
    assert store.client().zcard(sockets.sockets_key(world.editor.pk)) == 0


async def test_parallel_handshakes_cannot_exceed_the_limit(
    world: RealtimeWorld, timings: dict[str, int | float]
) -> None:
    timings["MAX_SOCKETS_PER_USER"] = 3
    racers = [
        communicator(socket_path(world.map, await ticket_for(world.editor, world.map)))
        for _ in range(6)
    ]

    await asyncio.gather(*(racer.connect() for racer in racers))
    outputs = await asyncio.gather(*(racer.receive_output(3) for racer in racers))

    assert sum(output["type"] == "websocket.send" for output in outputs) == 3
    assert [output["code"] for output in outputs if output["type"] == "websocket.close"] == [
        CloseCode.TOO_MANY_CONNECTIONS
    ] * 3
    await close(*racers)


async def test_leases_of_crashed_workers_expire(
    world: RealtimeWorld, timings: dict[str, int | float]
) -> None:
    timings["MAX_SOCKETS_PER_USER"] = 1
    stale = f"crashed-{uuid.uuid4()}"
    assert sockets.acquire(world.editor.pk, stale)
    await expect_rejected(
        communicator(socket_path(world.map, await ticket_for(world.editor, world.map))),
        CloseCode.TOO_MANY_CONNECTIONS,
    )

    store.client().zadd(sockets.sockets_key(world.editor.pk), {stale: 0})

    socket, _ = await open_socket(world.editor, world.map)
    await close(socket)


# ---------------------------------------------------------------- Redis unavailable


async def test_without_redis_the_handshake_fails_closed(
    world: RealtimeWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    ticket = await ticket_for(world.editor, world.map)

    def fail(*_: object, **__: object) -> None:
        raise redis.ConnectionError

    monkeypatch.setattr(redis.Redis, "getdel", fail)

    await expect_rejected(communicator(socket_path(world.map, ticket)), CloseCode.TRY_AGAIN_LATER)


async def test_without_redis_for_the_limit_the_handshake_fails_closed(
    world: RealtimeWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    ticket = await ticket_for(world.editor, world.map)

    def fail(*_: object, **__: object) -> bool:
        raise store.RealtimeUnavailable

    monkeypatch.setattr(sockets, "acquire", fail)

    await expect_rejected(communicator(socket_path(world.map, ticket)), CloseCode.TRY_AGAIN_LATER)
