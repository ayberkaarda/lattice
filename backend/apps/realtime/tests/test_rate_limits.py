"""Rate limits on the socket: the shared operation buckets, presence, abuse and Redis outages."""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING, Any

import pytest
from rest_framework.test import APIClient

from apps.realtime.schemas import CloseCode
from apps.realtime.tests.helpers import (
    close,
    create_frame,
    expect_close,
    open_socket,
    receive_type,
    send,
)
from apps.realtime.threads import in_db
from apps.workspaces.tests.helpers import auth
from common import ratelimit

if TYPE_CHECKING:
    from pytest_django.fixtures import Settings

    from apps.realtime.tests.conftest import RealtimeWorld

# Committed operations are not broadcast here (DiscardingSink): only acks and rejects matter.
pytestmark = pytest.mark.asyncio


@pytest.fixture
def small_buckets(settings: Settings) -> None:
    """Three operations and two presence updates, practically no refill."""
    settings.LATTICE_RATE_LIMIT_OPERATIONS_BURST = 3
    settings.LATTICE_RATE_LIMIT_OPERATIONS_PER_SECOND = 0.001
    settings.LATTICE_RATE_LIMIT_PRESENCE_BURST = 2
    settings.LATTICE_RATE_LIMIT_PRESENCE_PER_SECOND = 0.001


def _frame(world: RealtimeWorld, client_seq: int) -> dict[str, Any]:
    return create_frame(world.root, "x", client_id=str(uuid.uuid4()), client_seq=client_seq)


async def _rest_submit(world: RealtimeWorld) -> int:
    body = _frame(world, 1)
    del body["type"]
    headers = await in_db(auth)(world.editor)
    response = await in_db(APIClient().post)(
        f"/api/v1/maps/{world.map.pk}/operations/", body, **headers
    )
    return int(response.status_code)


@pytest.mark.usefixtures("small_buckets")
async def test_rest_and_socket_operations_draw_from_one_user_bucket(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)

    assert await _rest_submit(world) == 201
    assert await _rest_submit(world) == 201
    await send(socket, _frame(world, 1))
    await receive_type(socket, "op.ack")
    await send(socket, _frame(world, 2))
    reject = await receive_type(socket, "op.reject")

    assert reject["reason"] == "RATE_LIMITED"
    assert "retry in" in reject["detail"]
    assert await _rest_submit(world) == 429
    await close(socket)


@pytest.mark.usefixtures("small_buckets")
async def test_a_socket_operation_also_charges_the_connection_bucket(world: RealtimeWorld) -> None:
    socket, hello = await open_socket(world.editor, world.map)

    await send(socket, _frame(world, 1))
    await receive_type(socket, "op.ack")

    from apps.realtime import store  # noqa: PLC0415

    def tokens(key: str) -> float:
        value = store.client().hget(ratelimit.KEY_PREFIX + key, "t")
        assert isinstance(value, bytes)
        return float(value)

    assert tokens(ratelimit.user_operations_key(world.editor.pk)) == pytest.approx(2, abs=0.01)
    connection_key = ratelimit.connection_operations_key(hello["connection_id"])
    assert tokens(connection_key) == pytest.approx(2, abs=0.01)
    await close(socket)


@pytest.mark.usefixtures("small_buckets")
async def test_viewer_rejections_spend_no_tokens(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.viewer, world.map)

    for client_seq in range(1, 6):
        await send(socket, _frame(world, client_seq))
        assert (await receive_type(socket, "op.reject"))["reason"] == "FORBIDDEN"

    from apps.realtime import store  # noqa: PLC0415

    assert not store.client().exists(
        ratelimit.KEY_PREFIX + ratelimit.user_operations_key(world.viewer.pk)
    )
    await close(socket)


@pytest.mark.usefixtures("small_buckets")
async def test_presence_updates_have_their_own_bucket(world: RealtimeWorld) -> None:
    sender, _ = await open_socket(world.editor, world.map)
    watcher, _ = await open_socket(world.other, world.map)
    update = {"type": "presence.update", "state": {"cursor": {"x": 0, "y": 0}}}

    for _ in range(2):
        await send(sender, update)
        await receive_type(watcher, "presence.update")
    await send(sender, update)
    error = await receive_type(sender, "error")
    # Operations are untouched by presence.
    await send(sender, _frame(world, 1))
    await receive_type(sender, "op.ack")

    assert error["reason"] == "RATE_LIMITED"
    await close(sender, watcher)


@pytest.mark.usefixtures("small_buckets")
async def test_sustained_abuse_closes_the_socket_with_4429(
    world: RealtimeWorld, timings: dict[str, int | float]
) -> None:
    timings["ABUSE_REJECTIONS"] = 3
    timings["RATE_LIMIT_GRACE_SECONDS"] = 0  # count every refusal at once
    socket, _ = await open_socket(world.editor, world.map)
    for client_seq in range(1, 4):
        await send(socket, _frame(world, client_seq))
        await receive_type(socket, "op.ack")

    await send(socket, _frame(world, 4))
    assert (await receive_type(socket, "op.reject"))["reason"] == "RATE_LIMITED"
    for _ in range(3):  # the third exceeds the presence burst of 2
        await send(socket, {"type": "presence.update", "state": {}})
    assert (await receive_type(socket, "error"))["reason"] == "RATE_LIMITED"

    # Presence and operation rejections add up: the third one closes the socket.
    await send(socket, _frame(world, 5))
    await expect_close(socket, CloseCode.TOO_MANY_CONNECTIONS)


@pytest.mark.usefixtures("small_buckets")
async def test_rejections_outside_the_window_do_not_add_up(
    world: RealtimeWorld, timings: dict[str, int | float]
) -> None:
    timings["ABUSE_REJECTIONS"] = 2
    timings["RATE_LIMIT_GRACE_SECONDS"] = 0  # count every refusal at once
    timings["ABUSE_WINDOW_SECONDS"] = 0.2
    socket, _ = await open_socket(world.editor, world.map)
    for client_seq in range(1, 4):
        await send(socket, _frame(world, client_seq))
        await receive_type(socket, "op.ack")

    import asyncio  # noqa: PLC0415

    for client_seq in range(4, 7):
        await send(socket, _frame(world, client_seq))
        assert (await receive_type(socket, "op.reject"))["reason"] == "RATE_LIMITED"
        await asyncio.sleep(0.25)

    await send(socket, {"type": "ping"})
    await receive_type(socket, "pong")
    await close(socket)


async def test_without_redis_operations_fail_closed_and_the_socket_stays(
    world: RealtimeWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def fail(*_: object, **__: object) -> None:
        raise ratelimit.RateLimitUnavailable

    socket, _ = await open_socket(world.editor, world.map)
    monkeypatch.setattr(ratelimit.TokenBucketLimiter, "atake", fail)

    await send(socket, _frame(world, 1))
    reject = await receive_type(socket, "op.reject")
    await send(socket, {"type": "presence.update", "state": {}})
    error = await receive_type(socket, "error")
    await send(socket, {"type": "ping"})
    await receive_type(socket, "pong")

    assert reject["reason"] == "SERVICE_UNAVAILABLE"
    assert error["reason"] == "SERVICE_UNAVAILABLE"
    assert await in_db(_count_operations)() == 0
    await close(socket)


def _count_operations() -> int:
    from apps.operations.models import Operation  # noqa: PLC0415

    return Operation.objects.count()
