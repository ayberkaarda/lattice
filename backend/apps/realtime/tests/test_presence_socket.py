"""Presence through the socket: hello, snapshots, updates, expiry and leave."""

from __future__ import annotations

import asyncio
import json
import uuid
from typing import TYPE_CHECKING

import pytest

from apps.realtime import presence
from apps.realtime.schemas import (
    PresenceBroadcastMessage,
    PresenceSnapshotMessage,
)
from apps.realtime.tests.helpers import (
    close,
    create_frame,
    expect_silence,
    open_socket,
    receive_type,
    send,
)

if TYPE_CHECKING:
    from pytest_django.fixtures import Settings

    from apps.realtime.tests.conftest import RealtimeWorld

pytestmark = pytest.mark.asyncio


def _stored(world: RealtimeWorld) -> dict[str, dict[str, object]]:
    return {
        entry.connection_id: entry.state
        for entry in presence.PresenceStore().snapshot(world.map.pk)
    }


async def test_joining_shows_up_in_hello_and_in_a_snapshot_for_the_others(
    world: RealtimeWorld,
) -> None:
    first, first_hello = await open_socket(world.editor, world.map)
    second, second_hello = await open_socket(world.viewer, world.map)

    snapshot = await receive_type(first, "presence.snapshot")

    PresenceSnapshotMessage.model_validate_json(json.dumps(snapshot))
    expected = sorted(
        [
            {"connection_id": first_hello["connection_id"], "user_id": str(world.editor.pk)},
            {"connection_id": second_hello["connection_id"], "user_id": str(world.viewer.pk)},
        ],
        key=lambda item: item["connection_id"],
    )
    listed = [{key: e[key] for key in ("connection_id", "user_id")} for e in snapshot["presence"]]
    assert listed == expected
    assert second_hello["presence"] == snapshot["presence"]
    # The joiner does not get its own snapshot again.
    await expect_silence(second)
    await close(first, second)


async def test_updates_reach_the_others_with_the_cursor_which_is_never_stored(
    world: RealtimeWorld,
) -> None:
    sender, hello = await open_socket(world.editor, world.map)
    watcher, _ = await open_socket(world.other, world.map)
    await receive_type(sender, "presence.snapshot")
    node = str(uuid.uuid7())
    state = {"cursor": {"x": 12.5, "y": -4.0}, "selection": [node]}

    await send(sender, {"type": "presence.update", "state": state})
    update = await receive_type(watcher, "presence.update")

    PresenceBroadcastMessage.model_validate_json(json.dumps(update))
    assert update == {
        "type": "presence.update",
        "connection_id": hello["connection_id"],
        "user_id": str(world.editor.pk),
        "state": state,
    }
    await expect_silence(sender)  # no echo to the sender
    assert _stored(world)[hello["connection_id"]] == {"selection": [node]}
    # A later joiner sees the stored state, without the cursor.
    late, late_hello = await open_socket(world.owner, world.map)
    entry = next(e for e in late_hello["presence"] if e["connection_id"] == hello["connection_id"])
    assert entry["state"] == {"selection": [node]}
    await close(sender, watcher, late)


async def test_two_tabs_of_one_user_are_two_entries(world: RealtimeWorld) -> None:
    first, first_hello = await open_socket(world.editor, world.map)
    second, second_hello = await open_socket(world.editor, world.map)

    entries = second_hello["presence"]

    assert first_hello["connection_id"] != second_hello["connection_id"]
    assert {entry["connection_id"] for entry in entries} == {
        first_hello["connection_id"],
        second_hello["connection_id"],
    }
    assert {entry["user_id"] for entry in entries} == {str(world.editor.pk)}
    await close(first, second)


async def test_closing_leaves_and_tells_the_others(world: RealtimeWorld) -> None:
    staying, _ = await open_socket(world.editor, world.map)
    leaving, leaving_hello = await open_socket(world.viewer, world.map)
    await receive_type(staying, "presence.snapshot")

    await leaving.disconnect()
    snapshot = await receive_type(staying, "presence.snapshot")

    assert leaving_hello["connection_id"] not in {e["connection_id"] for e in snapshot["presence"]}
    assert leaving_hello["connection_id"] not in _stored(world)
    await close(staying)


async def test_entries_expire_without_pings_and_a_ping_brings_them_back(
    world: RealtimeWorld, settings: Settings
) -> None:
    settings.LATTICE_PRESENCE_TTL_SECONDS = 0.3
    socket, hello = await open_socket(world.editor, world.map)
    await send(socket, {"type": "presence.update", "state": {"editing": str(world.root.pk)}})
    await asyncio.sleep(0.1)
    assert hello["connection_id"] in _stored(world)

    await asyncio.sleep(0.4)
    assert hello["connection_id"] not in _stored(world)

    await send(socket, {"type": "ping"})
    await receive_type(socket, "pong")
    assert _stored(world)[hello["connection_id"]] == {"editing": str(world.root.pk)}
    # A ping on a live entry only extends it.
    await send(socket, {"type": "ping"})
    await receive_type(socket, "pong")
    assert hello["connection_id"] in _stored(world)
    await close(socket)


async def test_viewers_may_send_presence_but_not_operations(world: RealtimeWorld) -> None:
    viewer, hello = await open_socket(world.viewer, world.map)
    editor, _ = await open_socket(world.editor, world.map)

    await send(viewer, {"type": "presence.update", "state": {"cursor": {"x": 1, "y": 2}}})
    update = await receive_type(editor, "presence.update")
    await send(viewer, create_frame(world.root, client_id=str(uuid.uuid4()), client_seq=1))
    reject = await receive_type(viewer, "op.reject")

    assert update["connection_id"] == hello["connection_id"]
    assert reject["reason"] == "FORBIDDEN"
    await close(viewer, editor)


async def test_without_redis_presence_degrades_and_the_socket_stays(
    world: RealtimeWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def fail(*_: object, **__: object) -> None:
        raise presence.PresenceUnavailable

    for name in ("ajoin", "arefresh", "aleave", "asnapshot"):
        monkeypatch.setattr(presence.PresenceStore, name, fail)

    socket, hello = await open_socket(world.editor, world.map)
    await send(socket, {"type": "presence.update", "state": {}})
    error = await receive_type(socket, "error")
    await send(socket, {"type": "ping"})
    pong = await receive_type(socket, "pong")

    assert hello["presence"] == []
    assert error["reason"] == "SERVICE_UNAVAILABLE"
    assert pong["type"] == "pong"
    await close(socket)
