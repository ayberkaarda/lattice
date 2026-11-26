import json
import logging
from typing import TYPE_CHECKING

import structlog

if TYPE_CHECKING:
    import io


def test_structlog_and_stdlib_records_render_as_json(log_stream: io.StringIO) -> None:
    structlog.get_logger("lattice.test").warning("structured_event", answer=42)
    logging.getLogger("django.test").warning("plain %s", "message")

    lines = [json.loads(line) for line in log_stream.getvalue().splitlines()]

    assert lines[0]["event"] == "structured_event"
    assert lines[0]["answer"] == 42
    assert lines[0]["level"] == "warning"
    assert lines[0]["logger"] == "lattice.test"
    assert lines[0]["timestamp"].endswith("Z")
    assert lines[1]["event"] == "plain message"
    assert lines[1]["logger"] == "django.test"


def _explode() -> None:
    message = "boom"
    raise RuntimeError(message)


def test_exceptions_are_rendered_into_the_record(log_stream: io.StringIO) -> None:
    try:
        _explode()
    except RuntimeError:
        structlog.get_logger("lattice.test").exception("failed")

    record = json.loads(log_stream.getvalue().splitlines()[0])

    assert record["event"] == "failed"
    assert "RuntimeError: boom" in record["exception"]
