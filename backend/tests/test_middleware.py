import json
from typing import TYPE_CHECKING

import pytest
import structlog

if TYPE_CHECKING:
    import io

    from django.test import Client


def test_generates_request_id_when_missing(client: Client) -> None:
    response = client.get("/healthz")

    assert len(response["X-Request-ID"]) == 32


def test_reuses_plain_client_request_id(client: Client) -> None:
    response = client.get("/healthz", headers={"X-Request-ID": "edge-1234.abc_DEF"})

    assert response["X-Request-ID"] == "edge-1234.abc_DEF"


@pytest.mark.parametrize("bad_id", ["has space", "x" * 129, "semi;colon", ""])
def test_replaces_unsafe_client_request_id(client: Client, bad_id: str) -> None:
    response = client.get("/healthz", headers={"X-Request-ID": bad_id})

    assert response["X-Request-ID"] != bad_id
    assert len(response["X-Request-ID"]) == 32


def test_logs_one_completion_record_with_request_id(
    client: Client, log_stream: io.StringIO
) -> None:
    response = client.get("/healthz", headers={"X-Request-ID": "trace-42"})

    records = [json.loads(line) for line in log_stream.getvalue().splitlines()]
    finished = [r for r in records if r["event"] == "request_finished"]
    assert response.status_code == 200
    assert finished == [
        {
            "event": "request_finished",
            "request_id": "trace-42",
            "method": "GET",
            "path": "/healthz",
            "status": 200,
            "duration_ms": finished[0]["duration_ms"],
            "level": "info",
            "logger": "lattice.request",
            "timestamp": finished[0]["timestamp"],
        }
    ]
    assert structlog.contextvars.get_contextvars() == {}
