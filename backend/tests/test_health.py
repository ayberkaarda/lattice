import json
import socket
import threading
import time
from typing import TYPE_CHECKING

import pytest
import redis
from django.db import OperationalError
from django.db.backends.base.base import BaseDatabaseWrapper
from django.test import Client, override_settings

from common import health

if TYPE_CHECKING:
    from collections.abc import Iterator

# Generous upper bound for a 503 caused by a stalled dependency.
READINESS_BOUND_SECONDS = health.READINESS_TIMEOUT_SECONDS + 1.0


@pytest.fixture
def release() -> Iterator[threading.Event]:
    """An event that stalled fake checks wait on; set at teardown to free their threads."""
    event = threading.Event()
    yield event
    event.set()


@pytest.fixture
def stalled_redis() -> Iterator[str]:
    """A TCP listener that accepts connections and never answers."""
    with socket.create_server(("127.0.0.1", 0)) as server:
        server.listen()
        accepted: list[socket.socket] = []
        stop = threading.Event()

        def accept_forever() -> None:
            server.settimeout(0.1)
            while not stop.is_set():
                try:
                    accepted.append(server.accept()[0])
                except TimeoutError:
                    continue

        thread = threading.Thread(target=accept_forever, daemon=True)
        thread.start()
        yield f"redis://127.0.0.1:{server.getsockname()[1]}/0"
        stop.set()
        thread.join()
        for conn in accepted:
            conn.close()


def test_healthz_reports_ok_without_touching_dependencies(client: Client) -> None:
    response = client.get("/healthz")

    assert response.status_code == 200
    assert response.json() == {"status": "ok"}
    assert "no-cache" in response["Cache-Control"]


def test_healthz_allows_head(client: Client) -> None:
    assert client.head("/healthz").status_code == 200


@pytest.mark.parametrize("path", ["/healthz", "/readyz"])
def test_probes_reject_unsafe_methods(client: Client, path: str) -> None:
    assert client.post(path).status_code == 405


@pytest.mark.django_db
def test_readyz_reports_ok_when_dependencies_are_up(client: Client) -> None:
    response = client.get("/readyz")

    assert response.status_code == 200
    assert response.json() == {"status": "ok", "checks": {"database": "ok", "redis": "ok"}}


@pytest.mark.django_db
def test_readyz_reports_database_failure(client: Client, monkeypatch: pytest.MonkeyPatch) -> None:
    def broken_cursor(_self: BaseDatabaseWrapper) -> None:
        message = "database unavailable"
        raise OperationalError(message)

    # Patched on the class: the check may run on another thread's connection.
    monkeypatch.setattr(BaseDatabaseWrapper, "cursor", broken_cursor)

    response = client.get("/readyz")

    assert response.status_code == 503
    assert response.json() == {"status": "error", "checks": {"database": "error", "redis": "ok"}}


@pytest.mark.django_db
def test_readyz_reports_redis_failure(client: Client) -> None:
    # Port 9 (discard) on loopback refuses connections immediately.
    with override_settings(REDIS_URL="redis://127.0.0.1:9/0"):
        response = client.get("/readyz")

    assert response.status_code == 503
    assert response.json() == {"status": "error", "checks": {"database": "ok", "redis": "error"}}


@pytest.mark.django_db
def test_readyz_answers_503_in_bounded_time_when_database_stalls(
    client: Client, monkeypatch: pytest.MonkeyPatch, release: threading.Event
) -> None:
    def stalled_cursor(_self: BaseDatabaseWrapper) -> None:
        release.wait(30)

    monkeypatch.setattr(BaseDatabaseWrapper, "cursor", stalled_cursor)

    started = time.monotonic()
    response = client.get("/readyz")
    elapsed = time.monotonic() - started

    assert response.status_code == 503
    assert response.json()["checks"] == {"database": "error", "redis": "ok"}
    assert elapsed < READINESS_BOUND_SECONDS


@pytest.mark.django_db
def test_readyz_answers_503_in_bounded_time_when_redis_stalls(
    client: Client, stalled_redis: str
) -> None:
    started = time.monotonic()
    with override_settings(REDIS_URL=stalled_redis):
        response = client.get("/readyz")
    elapsed = time.monotonic() - started

    assert response.status_code == 503
    assert response.json()["checks"] == {"database": "ok", "redis": "error"}
    assert elapsed < READINESS_BOUND_SECONDS


@pytest.mark.django_db
def test_readyz_answers_503_when_redis_is_misconfigured(client: Client) -> None:
    with override_settings(REDIS_URL="redis://127.0.0.1:6379/0?db=abc"):
        response = client.get("/readyz")

    assert response.status_code == 503
    assert response.json()["checks"] == {"database": "ok", "redis": "error"}


@pytest.mark.django_db
def test_readyz_answers_503_when_every_worker_is_stuck(
    client: Client, monkeypatch: pytest.MonkeyPatch, release: threading.Event
) -> None:
    def stalled_cursor(_self: BaseDatabaseWrapper) -> None:
        release.wait(30)

    monkeypatch.setattr(BaseDatabaseWrapper, "cursor", stalled_cursor)

    started = time.monotonic()
    statuses = [client.get("/readyz").status_code for _ in range(health.READINESS_WORKERS + 1)]
    per_request = (time.monotonic() - started) / len(statuses)

    assert statuses == [503] * len(statuses)
    assert per_request < READINESS_BOUND_SECONDS


def test_redis_client_is_shared_uses_short_timeouts_and_never_retries() -> None:
    client = health.redis_client()

    assert client is health.redis_client()
    assert isinstance(client, redis.Redis)
    kwargs = client.connection_pool.connection_kwargs
    assert kwargs["socket_timeout"] == health.REDIS_TIMEOUT_SECONDS
    assert kwargs["socket_connect_timeout"] == health.REDIS_TIMEOUT_SECONDS
    assert kwargs["retry"].get_retries() == 0


def test_response_is_json(client: Client) -> None:
    response = client.get("/healthz")

    assert response["Content-Type"] == "application/json"
    assert json.loads(response.content) == {"status": "ok"}
