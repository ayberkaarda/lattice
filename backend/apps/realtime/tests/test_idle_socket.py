"""A socket stays usable while idle longer than the channel layer's blocking read."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import pytest

from apps.realtime.tests.helpers import close, open_socket, receive_type, send

if TYPE_CHECKING:
    from apps.realtime.tests.conftest import RealtimeWorld

pytestmark = pytest.mark.asyncio


async def test_an_idle_socket_still_answers_a_ping_after_six_seconds(
    world: RealtimeWorld,
) -> None:
    # Longer than the layer's 5 s blocking pop: the read must not time out.
    socket, hello = await open_socket(world.editor, world.map)
    await asyncio.sleep(6.5)

    await send(socket, {"type": "ping"})
    pong = await receive_type(socket, "pong")

    assert pong["version"] == hello["version"]
    await close(socket)
