"""Bounded exports: streaming in chunks, the byte budget, row bounds and export slots."""

from __future__ import annotations

import datetime as dt
import json
import time
import tracemalloc
from typing import TYPE_CHECKING, Any

import pytest
import redis
from asgiref.sync import async_to_sync
from django.core.signals import request_finished
from django.db import close_old_connections
from django.test import AsyncClient

from apps.exports import concurrency, renderers, views
from apps.exports.tests.helpers import link, node, read, source
from apps.maps import selectors as map_selectors
from apps.maps.tests.factories import add_node
from apps.workspaces.tests.helpers import auth

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

    from pytest_django.fixtures import Settings
    from rest_framework.test import APIClient

    from apps.maps.tests.conftest import MapWorld

EXPORTED_AT = dt.datetime(2026, 11, 26, 9, 0, tzinfo=dt.UTC)
MiB = 1024 * 1024

# Worst case for escaping and UTF-8: 2 000 characters (the text limit) that are
# all ASCII punctuation (doubled by escaping) or outside the BMP (4 bytes each,
# 4 bytes per character in a Python string).
HEAVY_TEXT = ("*[<&" * 250) + ("\U0001f600" * 1000)


def _heavy_source() -> Any:  # noqa: ANN401
    """10 000 nodes of maximum-length heavy text, 20 000 links (all into heavy targets)."""
    nodes = [node(0, None, "V", HEAVY_TEXT)]
    nodes += [node(i, 0, f"V{i:05d}", HEAVY_TEXT) for i in range(1, 100)]
    nodes += [node(i, 1 + i % 99, f"V{i:05d}", HEAVY_TEXT) for i in range(100, 10_000)]
    links = [link(i, i % 10_000, (i * 7 + 1) % 10_000, "*" * 200) for i in range(20_000)]
    links = [row for row in links if row["source_id"] != row["target_id"]]
    return source(nodes, links)


def _url(target: Any, kind: str = "markdown") -> str:  # noqa: ANN401
    return f"/api/v1/maps/{target.pk}/export/?kind={kind}"


# ---------------------------------------------------------------- renderer streams


def test_json_chunks_hold_the_to_json_document() -> None:
    small = source(
        [node(0, None, "V", "root"), node(1, 0, "V", 'a\u2028b "q" \\')],
        [link(0, 1, 0, "l")],
        settings={"layout": "radial"},
    )
    empty = source([node(0, None, "V", "root")])

    for snap in (small, empty):
        data = b"".join(renderers.json_chunks(snap, exported_at=EXPORTED_AT))
        assert json.loads(data) == renderers.to_json(snap, exported_at=EXPORTED_AT)
        assert data.endswith(b"}\n")
    assert b'"links": []' in b"".join(renderers.json_chunks(empty, exported_at=EXPORTED_AT))


def test_streams_are_repeatable_and_measured_exactly() -> None:
    heavy = source([node(0, None, "V", HEAVY_TEXT), node(1, 0, "V", HEAVY_TEXT)], [link(0, 1, 0)])

    renders: list[Callable[[], Iterator[bytes]]] = [
        lambda: renderers.markdown_chunks(heavy),
        lambda: renderers.json_chunks(heavy, exported_at=EXPORTED_AT),
    ]
    for render in renders:
        chunks = list(render())
        assert renderers.measure(render()) == sum(map(len, chunks))
        assert b"".join(chunks) == b"".join(render())


def test_chunks_stay_near_the_chunk_size() -> None:
    nodes = [node(0, None, "V", "root")] + [
        node(i, 0, f"V{i:05d}", HEAVY_TEXT) for i in range(1, 200)
    ]

    chunks = list(renderers.markdown_chunks(source(nodes)))

    assert len(chunks) > 10
    # A chunk closes as soon as it reaches the size; one piece is at most one escaped text.
    assert max(map(len, chunks)) < renderers.CHUNK_BYTES + 3 * len(HEAVY_TEXT.encode())


def _heavy_render(kind: str) -> Callable[[], Iterator[bytes]]:
    heavy = _heavy_source()
    if kind == "markdown":
        return lambda: renderers.markdown_chunks(heavy)
    return lambda: renderers.json_chunks(heavy, exported_at=EXPORTED_AT)


@pytest.mark.parametrize("kind", ["markdown", "json"])
def test_a_worst_case_map_streams_in_bounded_memory(kind: str) -> None:
    render = _heavy_render(kind)  # the snapshot itself is the request's baseline

    tracemalloc.start()
    try:
        sent = 0
        for chunk in render():
            sent += len(chunk)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    # Far larger than any budget would allow to hold at once...
    assert sent > (150 * MiB if kind == "markdown" else 40 * MiB)
    # ...yet streaming it never holds more than the tree index and a few chunks.
    assert peak < 8 * MiB, f"peak {peak / MiB:.1f} MiB"


@pytest.mark.parametrize("kind", ["markdown", "json"])
def test_a_worst_case_map_is_measured_and_sent_in_bounded_time(kind: str) -> None:
    render = _heavy_render(kind)
    budget = 64 * MiB

    started = time.perf_counter()
    refused = renderers.measure(render(), limit=budget)
    refusal = time.perf_counter() - started
    started = time.perf_counter()
    size = renderers.measure(render())
    sent = sum(len(chunk) for chunk in render())
    full = time.perf_counter() - started

    assert size == sent
    if kind == "markdown":
        # The default budget refuses it after reading just past the budget.
        assert budget < refused < budget + renderers.CHUNK_BYTES + 4 * MiB
        assert refusal < 10, f"refusal {refusal:.1f} s"
    else:
        assert refused == size <= budget
    # Measuring and streaming the whole document (budget lifted) stays bounded too.
    assert full < 45, f"{full:.1f} s"


# ---------------------------------------------------------------- byte budget


@pytest.mark.parametrize("kind", ["markdown", "json"])
def test_the_byte_budget_is_enforced_before_any_byte(
    api_client: APIClient, maps_world: MapWorld, settings: Settings, kind: str
) -> None:
    add_node(maps_world.root, "x" * 2000)
    settings.LATTICE_EXPORT_MAX_BYTES = 1500
    settings.LATTICE_EXPORT_MAX_CONCURRENT = 1

    refused = api_client.get(_url(maps_world.plan, kind), **auth(maps_world.owner))
    settings.LATTICE_EXPORT_MAX_BYTES = 64 * MiB
    allowed = api_client.get(_url(maps_world.plan, kind), **auth(maps_world.owner))

    assert refused.status_code == 409
    assert not refused.streaming
    assert refused["Content-Type"] == "application/problem+json"
    body = refused.json()
    assert (body["reason"], body["limit"], body["maximum"]) == (
        "LIMIT_EXCEEDED",
        "MAX_EXPORT_BYTES",
        1500,
    )
    # The refused export gave its slot back.
    assert allowed.status_code == 200
    data = read(allowed)
    assert int(allowed["Content-Length"]) == len(data)


def test_the_default_budget_comes_from_the_environment(settings: Settings) -> None:
    assert 64 * MiB == settings.LATTICE_EXPORT_MAX_BYTES
    assert settings.LATTICE_EXPORT_MAX_CONCURRENT == 1000  # lifted by the fixture


# ---------------------------------------------------------------- row bounds


def test_oversized_maps_are_refused_before_their_rows_are_loaded(
    api_client: APIClient,
    maps_world: MapWorld,
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_NODES_PER_MAP": 2}

    def never(map_id: Any) -> None:  # noqa: ANN401
        msg = f"snapshot of {map_id} loaded"
        raise AssertionError(msg)

    monkeypatch.setattr(map_selectors, "snapshot", never)

    response = api_client.get(_url(maps_world.plan), **auth(maps_world.owner))

    assert response.status_code == 409
    assert response.json()["limit"] == "MAX_NODES_PER_MAP"


# ---------------------------------------------------------------- export slots


def test_exports_in_progress_are_bounded_per_user(
    api_client: APIClient, maps_world: MapWorld, settings: Settings
) -> None:
    settings.LATTICE_EXPORT_MAX_CONCURRENT = 1
    world = maps_world

    first = api_client.get(_url(world.plan), **auth(world.viewer))
    second = api_client.get(_url(world.plan, "json"), **auth(world.viewer))
    other_user = api_client.get(_url(world.plan), **auth(world.editor))
    read(first)  # sending the first response releases its slot
    third = api_client.get(_url(world.plan), **auth(world.viewer))

    assert first.status_code == 200
    assert second.status_code == 429
    assert second.json()["reason"] == "RATE_LIMITED"
    assert other_user.status_code == 200
    assert third.status_code == 200


def test_closing_an_unread_response_releases_its_slot(
    api_client: APIClient, maps_world: MapWorld, settings: Settings
) -> None:
    settings.LATTICE_EXPORT_MAX_CONCURRENT = 1

    abandoned = api_client.get(_url(maps_world.plan), **auth(maps_world.owner))
    # As the test client does: closing must not close the test's database connection.
    request_finished.disconnect(close_old_connections)
    try:
        abandoned.close()
    finally:
        request_finished.connect(close_old_connections)
    again = api_client.get(_url(maps_world.plan), **auth(maps_world.owner))

    assert again.status_code == 200


def test_a_failed_read_releases_its_slot(
    api_client: APIClient,
    maps_world: MapWorld,
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings.LATTICE_EXPORT_MAX_CONCURRENT = 1
    original = map_selectors.snapshot
    calls: list[object] = []

    def fails_once(map_id: Any) -> Any:  # noqa: ANN401
        calls.append(map_id)
        if len(calls) == 1:
            raise concurrency.TooManyExports
        return original(map_id)

    monkeypatch.setattr(map_selectors, "snapshot", fails_once)

    failed = api_client.get(_url(maps_world.plan), **auth(maps_world.owner))
    again = api_client.get(_url(maps_world.plan), **auth(maps_world.owner))

    assert failed.status_code == 429
    assert again.status_code == 200


def test_slots_expire_when_never_released(maps_world: MapWorld, settings: Settings) -> None:
    settings.LATTICE_EXPORT_MAX_CONCURRENT = 1
    settings.LATTICE_EXPORT_SLOT_TTL_SECONDS = 0

    concurrency.acquire(maps_world.owner)
    concurrency.acquire(maps_world.owner)  # the first one expired at once


def test_release_is_idempotent_and_survives_redis_errors(
    maps_world: MapWorld, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings.LATTICE_EXPORT_MAX_CONCURRENT = 1
    slot = concurrency.acquire(maps_world.owner)
    slot.release()
    slot.release()
    broken = concurrency.acquire(maps_world.owner)

    def down(*args: object) -> None:
        del args
        raise redis.ConnectionError

    monkeypatch.setattr(concurrency._client(), "zrem", down)  # noqa: SLF001
    broken.release()  # logged, not raised; the slot expires on its own


def test_without_redis_exports_fail_closed(
    api_client: APIClient, maps_world: MapWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    def down() -> Any:  # noqa: ANN401
        def script(**kwargs: object) -> None:
            del kwargs
            raise redis.ConnectionError

        return script

    monkeypatch.setattr(concurrency, "_acquire_script", down)

    response = api_client.get(_url(maps_world.plan), **auth(maps_world.owner))

    assert response.status_code == 503
    assert response.json()["reason"] == "SERVICE_UNAVAILABLE"


# ---------------------------------------------------------------- ASGI


def test_under_asgi_the_export_streams_asynchronously(maps_world: MapWorld) -> None:
    add_node(maps_world.root, "Ümlaut 😀")
    headers = {"Authorization": auth(maps_world.owner)["HTTP_AUTHORIZATION"]}

    async def fetch() -> tuple[Any, bytes]:
        response: Any = await AsyncClient().get(_url(maps_world.plan), headers=headers)
        assert response.is_async
        body = b"".join([chunk async for chunk in response.streaming_content])
        return response, body

    response, body = async_to_sync(fetch)()

    assert response.status_code == 200
    assert int(response["Content-Length"]) == len(body)
    assert body.decode().endswith("  - Ümlaut 😀\n")


def test_stream_wrappers_release_on_close() -> None:
    released: list[str] = []
    sync = views.ChunkStream(iter([b"a", b"b"]), lambda: released.append("sync"))
    asynchronous = views.AsyncChunkStream(iter([b"c"]), lambda: released.append("async"))

    async def drain() -> list[bytes]:
        return [chunk async for chunk in asynchronous]

    assert list(sync) == [b"a", b"b"]
    assert async_to_sync(drain)() == [b"c"]
    sync.close()
    asynchronous.close()
    assert released == ["sync", "async"]
