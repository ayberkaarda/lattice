"""Wiring of the realtime app: ASGI routing, settings, sink, leases, log redaction."""

from __future__ import annotations

import asyncio
import logging
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any

import pytest
import redis
from asgiref.sync import async_to_sync
from channels.layers import channel_layers, get_channel_layer
from django.conf import settings

from apps.operations import broadcast as operations_broadcast
from apps.realtime import revocation, sockets, store
from apps.realtime.broadcast import ChannelLayerSink
from apps.realtime.groups import map_group, user_group
from apps.realtime.origin import OriginAllowlistMiddleware
from apps.realtime.revocation import RevocationReason
from apps.realtime.threads import in_db
from common.asgi import BodySizeLimitMiddleware
from config import asgi
from config.log_redaction import QueryStringRedactionFilter, redact, redact_query_strings
from config.settings import base

if TYPE_CHECKING:
    from pytest_django.fixtures import Settings

BACKEND = Path(settings.BASE_DIR)


# ---------------------------------------------------------------- ASGI and settings


def test_the_asgi_application_routes_http_and_websockets() -> None:
    routes = asgi.application.application_mapping

    assert set(routes) == {"http", "websocket"}
    assert isinstance(routes["http"], BodySizeLimitMiddleware)
    assert routes["http"].app is asgi.django_application
    assert routes["http"].max_body_bytes == 256 * 1024
    assert isinstance(routes["websocket"], OriginAllowlistMiddleware)


def test_non_websocket_scopes_pass_the_origin_check() -> None:
    seen: list[str] = []

    async def app(scope: dict[str, Any], *_: object) -> None:
        seen.append(scope["type"])

    asyncio.run(OriginAllowlistMiddleware(app)({"type": "http"}, None, None))  # type: ignore[arg-type]

    assert seen == ["http"]


def test_uvicorn_caps_websocket_frames_at_64_kb() -> None:
    dockerfile = (BACKEND / "Dockerfile").read_text(encoding="utf-8")

    assert '"--ws-max-size", "65536"' in dockerfile


def test_realtime_settings_follow_the_specification() -> None:
    realtime = base.LATTICE_REALTIME

    assert realtime["TICKET_TTL_SECONDS"] == 30
    assert realtime["RENEW_INTERVAL_SECONDS"] == 15 * 60
    assert realtime["IDLE_TIMEOUT_SECONDS"] == 60
    assert realtime["REVALIDATE_INTERVAL_SECONDS"] == 60
    assert realtime["SOCKET_LEASE_SECONDS"] > realtime["REVALIDATE_INTERVAL_SECONDS"]
    assert realtime["MAX_SOCKETS_PER_USER"] == 10
    assert base.LATTICE_OPERATION_SINK == "apps.realtime.broadcast.ChannelLayerSink"
    assert base.CHANNEL_LAYERS["default"]["BACKEND"] == "channels_redis.core.RedisChannelLayer"
    assert "apps.realtime" in base.INSTALLED_APPS


def test_the_socket_limit_is_configurable(monkeypatch: pytest.MonkeyPatch) -> None:
    from config.env import load_env  # noqa: PLC0415

    monkeypatch.setenv("LATTICE_MAX_SOCKETS_PER_USER", "3")
    env = load_env(None)

    assert env.max_sockets_per_user == 3


# ---------------------------------------------------------------- the sink


def test_the_sink_implements_the_operation_sink_protocol() -> None:
    assert isinstance(ChannelLayerSink(), operations_broadcast.OperationSink)


def test_the_sink_sends_to_the_map_group() -> None:
    map_id = uuid.uuid4()

    async def run() -> dict[str, Any]:
        layer = get_channel_layer()
        channel = await layer.new_channel()
        await layer.group_add(map_group(map_id), channel)
        await asyncio.to_thread(ChannelLayerSink().publish, map_id=map_id, operation={"seq": 7})
        message: dict[str, Any] = await asyncio.wait_for(layer.receive(channel), 3)
        await layer.group_discard(map_group(map_id), channel)
        return message

    channel_layers.backends = {}
    assert asyncio.run(run()) == {"type": "op.broadcast", "op": {"seq": 7}}
    channel_layers.backends = {}


@pytest.mark.django_db(transaction=True)
def test_without_a_channel_layer_nothing_is_sent(settings: Settings) -> None:
    settings.CHANNEL_LAYERS = {}
    channel_layers.backends = {}

    ChannelLayerSink().publish(map_id=uuid.uuid4(), operation={"seq": 1})
    revocation.notify_user(uuid.uuid4(), RevocationReason.SESSION_REVOKED)
    channel_layers.backends = {}


@pytest.mark.django_db(transaction=True)
def test_revocation_events_go_to_user_and_map_groups() -> None:
    user_id, map_id = uuid.uuid4(), uuid.uuid4()

    async def run() -> list[dict[str, Any]]:
        layer = get_channel_layer()
        channel = await layer.new_channel()
        await layer.group_add(user_group(user_id), channel)
        await layer.group_add(map_group(map_id), channel)
        await in_db(revocation.notify_user)(user_id, RevocationReason.SESSION_REVOKED)
        await in_db(revocation.notify_map)(map_id, RevocationReason.MAP_ARCHIVED)
        return [await asyncio.wait_for(layer.receive(channel), 3) for _ in range(2)]

    channel_layers.backends = {}
    assert asyncio.run(run()) == [
        {"type": "realtime.revalidate", "reason": "session_revoked"},
        {"type": "realtime.revalidate", "reason": "map_archived"},
    ]
    channel_layers.backends = {}


def test_group_names_are_valid_channel_group_names() -> None:
    layer = async_to_sync(_layer)()
    identifier = uuid.uuid4()

    assert layer.require_valid_group_name(map_group(identifier))
    assert layer.require_valid_group_name(user_group(identifier))


async def _layer() -> Any:  # noqa: ANN401
    return get_channel_layer()


# ---------------------------------------------------------------- leases


def test_lease_operations_fail_closed_without_redis(monkeypatch: pytest.MonkeyPatch) -> None:
    def fail(*_: object, **__: object) -> None:
        raise redis.ConnectionError

    user_id = uuid.uuid4()
    monkeypatch.setattr(store.client(), "evalsha", fail)
    monkeypatch.setattr(store.client(), "zrem", fail)

    with pytest.raises(store.RealtimeUnavailable):
        sockets.acquire(user_id, "a")
    with pytest.raises(store.RealtimeUnavailable):
        sockets.refresh(user_id, "a")
    with pytest.raises(store.RealtimeUnavailable):
        sockets.release(user_id, "a")


def test_a_connection_holds_one_slot_however_often_it_acquires(
    settings: Settings,
) -> None:
    settings.LATTICE_REALTIME = {**settings.LATTICE_REALTIME, "MAX_SOCKETS_PER_USER": 1}
    user_id = uuid.uuid4()

    assert sockets.acquire(user_id, "one")
    assert sockets.acquire(user_id, "one")
    assert not sockets.acquire(user_id, "two")
    sockets.release(user_id, "one")
    assert sockets.acquire(user_id, "two")
    sockets.release(user_id, "two")


# ---------------------------------------------------------------- log redaction


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("/ws/maps/abc/?ticket=secret", "/ws/maps/abc/?[redacted]"),
        (
            '1.2.3.4 - "GET /api/v1/x?since=4 HTTP/1.1" 200',
            '1.2.3.4 - "GET /api/v1/x?[redacted] HTTP/1.1" 200',
        ),
        ("/healthz", "/healthz"),
        ("no path ? here", "no path ? here"),
    ],
)
def test_query_strings_are_redacted(text: str, expected: str) -> None:
    assert redact(text) == expected


def _record(msg: object, args: Any) -> logging.LogRecord:  # noqa: ANN401
    return logging.LogRecord("uvicorn.access", logging.INFO, __file__, 1, msg, args, None)


def test_the_filter_rewrites_uvicorn_access_and_websocket_records() -> None:
    access = _record(
        '%s - "%s %s HTTP/%s" %d', ("1.2.3.4:5", "GET", "/ws/maps/a/?ticket=t", "1.1", 101)
    )
    websocket = _record('%s - "WebSocket %s" [accepted]', ("1.2.3.4:5", "/ws/maps/a/?ticket=t"))
    named = _record("%(path)s", ({"path": "/x?ticket=t"},))
    preformatted = _record("GET /x?ticket=t", None)
    other = _record(42, None)

    for record in (access, websocket, named, preformatted, other):
        assert QueryStringRedactionFilter().filter(record) is True
        assert "ticket=t" not in record.getMessage()
    assert access.getMessage() == '1.2.3.4:5 - "GET /ws/maps/a/?[redacted] HTTP/1.1" 101'


def test_the_logging_configuration_redacts_both_uvicorn_loggers() -> None:
    for name in ("uvicorn.access", "uvicorn.error"):
        assert base.LOGGING["loggers"][name]["filters"] == ["redact_query_strings"]
    assert base.LOGGING["filters"]["redact_query_strings"]["()"].endswith(
        "QueryStringRedactionFilter"
    )
    extended = redact_query_strings({"loggers": {"uvicorn.access": {"filters": ["x"]}}})
    assert extended["loggers"]["uvicorn.access"]["filters"] == ["x", "redact_query_strings"]
    assert extended["loggers"]["uvicorn.error"]["filters"] == ["redact_query_strings"]


def test_a_live_uvicorn_logger_redacts(caplog: pytest.LogCaptureFixture) -> None:
    logger = logging.getLogger("uvicorn.access")
    handler_filter = QueryStringRedactionFilter()
    logger.addFilter(handler_filter)
    try:
        with caplog.at_level(logging.INFO, logger="uvicorn.access"):
            logger.info('%s - "WebSocket %s" [accepted]', "1.2.3.4:5", "/ws/maps/a/?ticket=t")
    finally:
        logger.removeFilter(handler_filter)

    assert "ticket=t" not in caplog.text
