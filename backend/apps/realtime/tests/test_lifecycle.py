"""Socket lifetime: auth.renew, the renew deadline, the idle timeout, periodic revalidation."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import pytest
import redis
from django.db import DatabaseError

from apps.realtime import consumers, sockets, store
from apps.realtime.schemas import CloseCode
from apps.realtime.tests.helpers import (
    close,
    expect_close,
    open_socket,
    receive_type,
    send,
    session_of,
    ticket_for,
)
from apps.realtime.threads import in_db
from apps.workspaces.models import Membership

if TYPE_CHECKING:
    from channels.testing import WebsocketCommunicator

    from apps.realtime.tests.conftest import RealtimeWorld

pytestmark = pytest.mark.asyncio


async def _ping(socket: WebsocketCommunicator) -> None:
    await send(socket, {"type": "ping"})
    await receive_type(socket, "pong")


# ---------------------------------------------------------------- auth.renew


async def test_a_socket_that_does_not_renew_is_closed(
    world: RealtimeWorld, timings: dict[str, int | float]
) -> None:
    timings["RENEW_INTERVAL_SECONDS"] = 0.3
    socket, _ = await open_socket(world.editor, world.map)

    await expect_close(socket, CloseCode.AUTHENTICATION_FAILED, wait=2)


async def test_auth_renew_extends_the_socket_on_its_own_session(
    world: RealtimeWorld, timings: dict[str, int | float]
) -> None:
    timings["RENEW_INTERVAL_SECONDS"] = 0.8
    session = await session_of(world.editor)
    socket, _ = await open_socket(world.editor, world.map, session_id=session)
    opened = asyncio.get_running_loop().time()

    await asyncio.sleep(0.3)
    renew = await ticket_for(world.editor, world.map, session)
    await send(socket, {"type": "auth.renew", "ticket": renew})
    await _ping(socket)
    # Past the first deadline the socket is still open ...
    await asyncio.sleep(max(0.0, opened + 0.9 - asyncio.get_running_loop().time()))
    await _ping(socket)
    # ... and it must renew again before the next one.
    await expect_close(socket, CloseCode.AUTHENTICATION_FAILED, wait=2)


@pytest.mark.parametrize("owner", ["other_user", "other_map", "reused", "malformed"])
async def test_auth_renew_with_a_foreign_or_spent_ticket_closes_the_socket(
    world: RealtimeWorld, owner: str
) -> None:
    session = await session_of(world.editor)
    socket, _ = await open_socket(world.editor, world.map, session_id=session)
    if owner == "other_user":
        frame = {"type": "auth.renew", "ticket": await ticket_for(world.other, world.map)}
    elif owner == "other_map":
        from apps.maps.tests.factories import make_map  # noqa: PLC0415

        elsewhere = await in_db(make_map)(world.workspace, created_by=world.owner, title="B")
        ticket = await ticket_for(world.editor, elsewhere, session)
        frame = {"type": "auth.renew", "ticket": ticket}
    elif owner == "reused":
        ticket = await ticket_for(world.editor, world.map, session)
        await send(socket, {"type": "auth.renew", "ticket": ticket})
        await _ping(socket)
        frame = {"type": "auth.renew", "ticket": ticket}
    else:
        frame = {"type": "auth.renew"}

    await send(socket, frame)

    await expect_close(socket, CloseCode.AUTHENTICATION_FAILED)


async def test_auth_renew_without_redis_reports_an_error_and_keeps_the_socket(
    world: RealtimeWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    socket, _ = await open_socket(world.editor, world.map)
    ticket = await ticket_for(world.editor, world.map)

    def fail(*_: object, **__: object) -> None:
        raise redis.ConnectionError

    monkeypatch.setattr(redis.Redis, "getdel", fail)
    await send(socket, {"type": "auth.renew", "ticket": ticket})
    error = await receive_type(socket, "error")

    assert error["reason"] == "SERVICE_UNAVAILABLE"
    await _ping(socket)
    await close(socket)


async def test_auth_renew_re_reads_the_authorization(world: RealtimeWorld) -> None:
    session = await session_of(world.editor)
    socket, _ = await open_socket(world.editor, world.map, session_id=session)
    ticket = await ticket_for(world.editor, world.map, session)
    await in_db(Membership.objects.filter(user=world.editor).delete)()

    await send(socket, {"type": "auth.renew", "ticket": ticket})

    await expect_close(socket, CloseCode.FORBIDDEN)


# ---------------------------------------------------------------- idle timeout


async def test_a_silent_socket_is_closed_and_pings_keep_it_open(
    world: RealtimeWorld, timings: dict[str, int | float]
) -> None:
    timings["IDLE_TIMEOUT_SECONDS"] = 0.4
    chatty, _ = await open_socket(world.editor, world.map)
    silent, _ = await open_socket(world.other, world.map)

    for _ in range(4):
        await asyncio.sleep(0.2)
        await _ping(chatty)

    await expect_close(silent, CloseCode.GOING_AWAY, wait=0.1)
    await close(chatty)


# ---------------------------------------------------------------- periodic revalidation


async def test_access_is_re_read_periodically_without_any_event(
    world: RealtimeWorld, timings: dict[str, int | float]
) -> None:
    timings["REVALIDATE_INTERVAL_SECONDS"] = 0.3
    socket, _ = await open_socket(world.viewer, world.map)
    await in_db(Membership.objects.filter(user=world.viewer).delete)()

    await expect_close(socket, CloseCode.FORBIDDEN, wait=2)


async def test_periodic_revalidation_refreshes_the_socket_lease(
    world: RealtimeWorld, timings: dict[str, int | float]
) -> None:
    timings["REVALIDATE_INTERVAL_SECONDS"] = 0.2
    socket, _ = await open_socket(world.editor, world.map)
    key = sockets.sockets_key(world.editor.pk)

    def expiry() -> float:
        scores: list[tuple[bytes, float]] = store.client().zrange(key, 0, -1, withscores=True)  # type: ignore[assignment]
        assert len(scores) == 1
        return scores[0][1]

    first = expiry()
    await asyncio.sleep(0.5)

    assert expiry() > first
    await close(socket)


async def test_a_failing_lease_refresh_keeps_the_socket(
    world: RealtimeWorld, timings: dict[str, int | float], monkeypatch: pytest.MonkeyPatch
) -> None:
    timings["REVALIDATE_INTERVAL_SECONDS"] = 0.2
    socket, _ = await open_socket(world.editor, world.map)

    def fail(*_: object) -> None:
        raise store.RealtimeUnavailable

    monkeypatch.setattr(sockets, "refresh", fail)
    monkeypatch.setattr(sockets, "release", fail)
    await asyncio.sleep(0.4)

    await _ping(socket)
    await close(socket)


async def test_a_database_outage_during_revalidation_closes_with_try_again_later(
    world: RealtimeWorld, timings: dict[str, int | float], monkeypatch: pytest.MonkeyPatch
) -> None:
    timings["REVALIDATE_INTERVAL_SECONDS"] = 0.2
    socket, _ = await open_socket(world.editor, world.map)

    def fail(**_: object) -> None:
        raise DatabaseError

    monkeypatch.setattr(consumers, "check_access", fail)

    await expect_close(socket, CloseCode.TRY_AGAIN_LATER, wait=2)


async def test_an_unexpected_watchdog_failure_closes_the_socket(
    world: RealtimeWorld, timings: dict[str, int | float], monkeypatch: pytest.MonkeyPatch
) -> None:
    timings["REVALIDATE_INTERVAL_SECONDS"] = 0.2
    socket, _ = await open_socket(world.editor, world.map)

    def fail(**_: object) -> None:
        raise RuntimeError

    monkeypatch.setattr(consumers, "check_access", fail)

    await expect_close(socket, CloseCode.TRY_AGAIN_LATER, wait=2)
