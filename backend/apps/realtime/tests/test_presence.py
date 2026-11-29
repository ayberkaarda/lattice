"""Presence entries per connection with per-field expiry (apps.realtime.presence)."""

from __future__ import annotations

import asyncio
import time
import uuid
from typing import TYPE_CHECKING

import pytest
import redis
from django.conf import settings

from apps.realtime.presence import (
    PresenceEntry,
    PresenceStore,
    PresenceUnavailable,
    get_presence_store,
    presence_key,
)

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Iterator

    from pytest_django.fixtures import Settings

UNREACHABLE_URL = "redis://127.0.0.1:1/0"


@pytest.fixture
def map_id() -> uuid.UUID:
    return uuid.uuid4()


@pytest.fixture
def store() -> Iterator[PresenceStore]:
    instance = PresenceStore()
    yield instance
    instance.close()


@pytest.fixture
def raw() -> Iterator[redis.Redis]:
    client = redis.Redis.from_url(settings.REDIS_URL, decode_responses=True)
    yield client
    client.close()


def _run[T](store: PresenceStore, make: Callable[[], Awaitable[T]]) -> T:
    async def main() -> T:
        try:
            return await make()
        finally:
            await store.aclose()

    return asyncio.run(main())


def test_join_stores_one_field_per_connection_with_an_expiry(
    store: PresenceStore, raw: redis.Redis, map_id: uuid.UUID
) -> None:
    store.join(map_id, "c1", user_id="u1", state={"selection": ["n1"]})

    key = presence_key(map_id)
    assert key == f"presence:{map_id}"
    assert raw.hkeys(key) == ["c1"]
    assert 29_000 < raw.hpttl(key, "c1")[0] <= 30_000
    assert raw.ttl(key) == -1  # only the fields expire, not the hash
    assert store.snapshot(map_id) == [PresenceEntry("c1", "u1", {"selection": ["n1"]})]


def test_two_tabs_of_one_user_are_separate_entries(store: PresenceStore, map_id: uuid.UUID) -> None:
    store.join(map_id, "tab-b", user_id="u1")
    store.join(map_id, "tab-a", user_id="u1")
    store.join(map_id, "tab-c", user_id="u2")

    store.leave(map_id, "tab-a")

    assert store.snapshot(map_id) == [
        PresenceEntry("tab-b", "u1", {}),
        PresenceEntry("tab-c", "u2", {}),
    ]


def test_cursors_are_never_stored(
    store: PresenceStore, raw: redis.Redis, map_id: uuid.UUID
) -> None:
    store.join(map_id, "c1", user_id="u1", state={"cursor": {"x": 1, "y": 2}, "selection": []})

    assert "cursor" not in (raw.hget(presence_key(map_id), "c1") or "")
    assert store.snapshot(map_id)[0].state == {"selection": []}


def test_join_again_replaces_the_state(store: PresenceStore, map_id: uuid.UUID) -> None:
    store.join(map_id, "c1", user_id="u1", state={"selection": ["n1"]})
    store.join(map_id, "c1", user_id="u1", state={"selection": ["n2"]})

    assert store.snapshot(map_id) == [PresenceEntry("c1", "u1", {"selection": ["n2"]})]


def test_refresh_extends_the_expiry(
    raw: redis.Redis, map_id: uuid.UUID, settings: Settings
) -> None:
    settings.LATTICE_PRESENCE_TTL_SECONDS = 5
    short = PresenceStore()
    short.join(map_id, "c1", user_id="u1")
    raw.hpexpire(presence_key(map_id), 1_000, "c1")  # as if 4 s had passed

    refreshed = short.refresh(map_id, "c1")
    short.close()

    assert refreshed
    assert 4_000 < raw.hpttl(presence_key(map_id), "c1")[0] <= 5_000


def test_one_field_expires_while_another_stays(map_id: uuid.UUID, raw: redis.Redis) -> None:
    store = PresenceStore(ttl_seconds=0.6)
    try:
        store.join(map_id, "idle", user_id="u1")
        store.join(map_id, "active", user_id="u2")
        time.sleep(0.35)
        store.refresh(map_id, "active")
        time.sleep(0.35)

        entries = store.snapshot(map_id)
        stale = store.refresh(map_id, "idle")
        time.sleep(0.7)
        empty = store.snapshot(map_id)
    finally:
        store.close()

    assert entries == [PresenceEntry("active", "u2", {})]
    assert not stale  # the connection has to join again
    assert empty == []
    assert raw.exists(presence_key(map_id)) == 0  # the hash went with its last field


def test_refresh_of_an_unknown_connection_reports_it(
    store: PresenceStore, map_id: uuid.UUID
) -> None:
    assert not store.refresh(map_id, "never-joined")
    store.leave(map_id, "never-joined")  # leaving twice is harmless
    assert store.snapshot(map_id) == []


def test_foreign_values_are_skipped(
    store: PresenceStore, raw: redis.Redis, map_id: uuid.UUID
) -> None:
    store.join(map_id, "c1", user_id="u1")
    raw.hset(presence_key(map_id), mapping={"c2": "not json", "c3": '{"state": {}}', "c4": "[1]"})

    assert store.snapshot(map_id) == [PresenceEntry("c1", "u1", {})]


def test_the_asyncio_methods_cover_the_lifecycle(store: PresenceStore, map_id: uuid.UUID) -> None:
    async def lifecycle() -> tuple[list[PresenceEntry], bool, bool, list[PresenceEntry]]:
        await store.ajoin(map_id, "tab-1", user_id="u1", state={"selection": ["n1"]})
        await store.ajoin(map_id, "tab-2", user_id="u1")
        joined = await store.asnapshot(map_id)
        refreshed = await store.arefresh(map_id, "tab-1")
        await store.aleave(map_id, "tab-1")
        gone = await store.arefresh(map_id, "tab-1")
        return joined, refreshed, gone, await store.asnapshot(map_id)

    joined, refreshed, gone, left = _run(store, lifecycle)

    assert joined == [
        PresenceEntry("tab-1", "u1", {"selection": ["n1"]}),
        PresenceEntry("tab-2", "u1", {}),
    ]
    assert refreshed
    assert not gone
    assert left == [PresenceEntry("tab-2", "u1", {})]


def test_an_unreachable_redis_raises_presence_unavailable(map_id: uuid.UUID) -> None:
    store = PresenceStore(UNREACHABLE_URL)
    try:
        with pytest.raises(PresenceUnavailable):
            store.join(map_id, "c1", user_id="u1")
        with pytest.raises(PresenceUnavailable):
            _run(store, lambda: store.asnapshot(map_id))
    finally:
        store.close()


def test_every_redis_error_becomes_presence_unavailable(
    map_id: uuid.UUID, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fail(*_args: object, **_kwargs: object) -> object:
        raise redis.ConnectionError

    async def afail(*_args: object, **_kwargs: object) -> object:
        raise redis.ConnectionError

    store = PresenceStore()
    calls: list[Callable[[], object]] = [
        lambda: store.join(map_id, "c1", user_id="u1"),
        lambda: store.refresh(map_id, "c1"),
        lambda: store.leave(map_id, "c1"),
        lambda: store.snapshot(map_id),
    ]
    acalls: list[Callable[[], Awaitable[object]]] = [
        lambda: store.ajoin(map_id, "c1", user_id="u1"),
        lambda: store.arefresh(map_id, "c1"),
        lambda: store.aleave(map_id, "c1"),
        lambda: store.asnapshot(map_id),
    ]
    # Patched only inside the block: the fixtures still need a working client.
    try:
        with monkeypatch.context() as patch:
            patch.setattr(redis.Redis, "execute_command", fail)
            patch.setattr(redis.asyncio.Redis, "execute_command", afail)
            for call in calls:
                with pytest.raises(PresenceUnavailable):
                    call()
            for acall in acalls:
                with pytest.raises(PresenceUnavailable):
                    _run(store, acall)
    finally:
        store.close()


def test_the_ttl_defaults_to_thirty_seconds_and_follows_the_settings(
    settings: Settings,
) -> None:
    assert PresenceStore().ttl_ms == 30_000
    settings.LATTICE_PRESENCE_TTL_SECONDS = 12
    assert PresenceStore().ttl_ms == 12_000
    assert PresenceStore(ttl_seconds=0.25).ttl_ms == 250


def test_the_process_wide_store_is_shared() -> None:
    assert get_presence_store() is get_presence_store()
    asyncio.run(PresenceStore().aclose())  # closing an unused client is harmless
