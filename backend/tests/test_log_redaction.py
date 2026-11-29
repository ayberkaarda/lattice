"""Query strings (realtime tickets) never reach the rendered logs.

The unit tests feed records shaped exactly like uvicorn's; the live tests run a
real uvicorn server on a free loopback port, perform WebSocket handshakes and
HTTP requests against it, and read what the configured "console" handler
(structured renderer, redaction filters) actually wrote.
"""

from __future__ import annotations

import asyncio
import io
import json
import logging
import socket
import sys
import threading
import time
from typing import TYPE_CHECKING, Any

import pytest
import structlog
import uvicorn
from django.conf import settings

from config.log_redaction import REDACTED, QueryStringRedactionFilter, redact, redact_query_strings

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

TICKET = "tkt0123456789abcdefSENTINEL"
MAP = "/ws/maps/00000000-0000-4000-8000-000000000000/"

#: Query strings that defeat a delimiter-guessing pattern.
QUERIES = (
    f"ticket={TICKET}",
    f"x='&ticket={TICKET}",
    f'x="&ticket={TICKET}',
    f"a=1&b=2&ticket={TICKET}&c=3",
    f"a=%26%3F%22%27%20&ticket={TICKET}",
    f"ticket={TICKET}&x='",
)


def _record(name: str, msg: object, args: Any, exc_info: Any = None) -> logging.LogRecord:  # noqa: ANN401
    return logging.LogRecord(name, logging.INFO, __file__, 1, msg, args, exc_info)


def _filtered(record: logging.LogRecord) -> logging.LogRecord:
    assert QueryStringRedactionFilter().filter(record) is True
    return record


# ---------------------------------------------------------------- records shaped like uvicorn's


@pytest.mark.parametrize("query", QUERIES)
def test_uvicorn_access_records_lose_the_whole_query(query: str) -> None:
    record = _filtered(
        _record(
            "uvicorn.access",
            '%s - "%s %s HTTP/%s" %d',
            ("127.0.0.1:5000", "GET", f"{MAP}?{query}", "1.1", 101),
        )
    )

    assert record.getMessage() == f'127.0.0.1:5000 - "GET {MAP}{REDACTED} HTTP/1.1" 101'


@pytest.mark.parametrize("query", QUERIES)
@pytest.mark.parametrize("outcome", ["[accepted]", "403", "%d"])
def test_websocket_handshake_records_lose_the_whole_query(query: str, outcome: str) -> None:
    args: tuple[object, ...] = ("127.0.0.1:5000", f"{MAP}?{query}")
    if outcome == "%d":
        args = (*args, 401)
    record = _filtered(_record("uvicorn.error", f'%s - "WebSocket %s" {outcome}', args))

    message = record.getMessage()
    assert TICKET not in message
    assert f'"WebSocket {MAP}{REDACTED}"' in message


@pytest.mark.parametrize("query", QUERIES)
def test_preformatted_messages_lose_the_query(query: str) -> None:
    message = f'127.0.0.1:5000 - "WebSocket {MAP}?{query}" [accepted]'

    assert TICKET not in redact(message)
    assert redact(message).startswith(f'127.0.0.1:5000 - "WebSocket {MAP}{REDACTED}')


def test_absolute_urls_and_bare_ticket_parameters_are_redacted() -> None:
    text = f"wss://edge.example/ws/maps/a/?x='&ticket={TICKET} then ticket={TICKET}&y=1"

    assert TICKET not in redact(text)
    assert redact("/healthz and no query") == "/healthz and no query"
    assert redact("what? nothing") == "what? nothing"


def test_named_arguments_are_redacted() -> None:
    record = _filtered(_record("uvicorn.error", "%(target)s", ({"target": f"{MAP}?x='&ticket=T"},)))

    assert record.getMessage() == f"{MAP}{REDACTED}"


def test_exception_tracebacks_are_redacted() -> None:
    try:
        msg = f"cannot route {MAP}?x='&ticket={TICKET}"
        raise RuntimeError(msg)  # noqa: TRY301
    except RuntimeError:
        record = _filtered(
            _record("uvicorn.error", "Exception in ASGI application\n", None, sys.exc_info())
        )

    rendered = logging.Formatter().format(record)
    assert TICKET not in rendered
    assert "RuntimeError: cannot route" in rendered


def test_filtered_records_keep_exc_info_and_json_keeps_the_exception_field() -> None:
    handler = next(h for h in logging.getLogger("uvicorn.error").handlers if h.name == "console")
    assert handler.formatter is not None
    try:
        msg = f"cannot route {MAP}?x='&ticket={TICKET}"
        raise RuntimeError(msg)  # noqa: TRY301
    except RuntimeError:
        exc_info = sys.exc_info()
    record = _filtered(_record("uvicorn.error", "Exception in ASGI application\n", None, exc_info))

    # Other readers (caplog, further handlers) still see the live exception.
    assert record.exc_info is exc_info
    line = json.loads(handler.formatter.format(record))
    assert line["event"] == "Exception in ASGI application\n"
    assert "RuntimeError: cannot route /ws/maps/" in line["exception"]
    assert TICKET not in json.dumps(line)
    assert record.exc_info is exc_info


def test_structlog_event_fields_carrying_urls_are_redacted() -> None:
    event = {
        "event": "realtime.rejected",
        "url": f"{MAP}?x='&ticket={TICKET}",
        "query_string": f"ticket={TICKET}".encode(),
        "nested": {"targets": [f"wss://h{MAP}?a=%26&ticket={TICKET}"]},
        "exception": f'Traceback ...\nValueError: "{MAP}?x=\'&ticket={TICKET}"',
        "count": 3,
    }
    record = _filtered(_record("lattice.realtime", event, ()))

    fields = record.msg
    assert isinstance(fields, dict)
    assert TICKET not in repr(fields)
    assert fields["query_string"] == REDACTED
    assert fields["url"] == f"{MAP}{REDACTED}"
    assert fields["count"] == 3
    assert fields["event"] == "realtime.rejected"
    assert TICKET in str(event["url"])  # the caller's dict is left untouched


def test_the_filter_is_idempotent() -> None:
    once = _filtered(
        _record("uvicorn.access", '%s - "WebSocket %s" 403', ("c", f"{MAP}?ticket={TICKET}"))
    )
    twice = _filtered(once)

    assert twice.getMessage() == f'c - "WebSocket {MAP}{REDACTED}" 403'


def _best_time(function: Callable[[], object], repeat: int = 5) -> float:
    best = float("inf")
    for _ in range(repeat):
        start = time.perf_counter()
        function()
        best = min(best, time.perf_counter() - start)
    return best


def _slashes(count: int) -> str:
    return "/a" * count


@pytest.mark.parametrize(
    ("build", "expected"),
    [
        (lambda path: path, lambda path: path),
        (lambda path: f"{path}?ticket={TICKET}", lambda path: f"{path}{REDACTED}"),
        (lambda path: f"{path} ?x", lambda path: f"{path} ?x"),
        (
            lambda path: f'GET {path} HTTP/1.1 then "{MAP}?x=\'&ticket={TICKET}"',
            lambda path: f'GET {path} HTTP/1.1 then "{MAP}{REDACTED}',
        ),
    ],
    ids=["no-query", "query-at-end", "question-mark-after-whitespace", "query-later"],
)
def test_long_slash_heavy_text_is_redacted_in_linear_time(
    build: Callable[[str], str], expected: Callable[[str], str]
) -> None:
    small, large = 1_000, 8_000  # eight times the input

    for count in (small, large):
        assert redact(build(_slashes(count))) == expected(_slashes(count))
    small_time = _best_time(lambda: redact(build(_slashes(small))))
    large_time = _best_time(lambda: redact(build(_slashes(large))))

    # Linear work scales by about 8; quadratic work by about 64.
    assert large_time < max(24 * small_time, 0.02), (small_time, large_time)


def test_long_slash_heavy_records_are_formatted_in_linear_time() -> None:
    handler = next(h for h in logging.getLogger("uvicorn.error").handlers if h.name == "console")
    assert handler.formatter is not None
    formatter = handler.formatter

    def render(count: int) -> str:
        record = _record(
            "uvicorn.error",
            '%s - "WebSocket %s" [accepted] %s',
            ("c", f"{_slashes(count)}?ticket={TICKET}", _slashes(count)),
        )
        assert QueryStringRedactionFilter().filter(record)
        return formatter.format(record)

    assert TICKET not in render(8_000)
    small_time = _best_time(lambda: render(1_000))
    large_time = _best_time(lambda: render(8_000))

    assert large_time < max(24 * small_time, 0.05), (small_time, large_time)


def test_a_record_is_redacted_once_across_logger_and_handler_filters(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from config import log_redaction  # noqa: PLC0415

    calls: list[str] = []
    original = log_redaction.redact

    def counting(text: str) -> str:
        calls.append(text)
        return original(text)

    monkeypatch.setattr(log_redaction, "redact", counting)
    record = _record("uvicorn.error", '%s - "WebSocket %s" 403', ("c", f"{MAP}?ticket={TICKET}"))
    for _ in range(3):  # the uvicorn logger filter, the handler filter, a further handler
        assert QueryStringRedactionFilter().filter(record)

    assert record.getMessage() == f'c - "WebSocket {MAP}{REDACTED}" 403'
    assert len(calls) == 2  # the message and the one free-text argument, once each


def test_every_handler_of_the_logging_configuration_redacts() -> None:
    for name, handler in settings.LOGGING["handlers"].items():
        assert "redact_query_strings" in handler.get("filters", []), name
    extended = redact_query_strings({"handlers": {"h": {"filters": ["x"]}}})
    assert extended["handlers"]["h"]["filters"] == ["x", "redact_query_strings"]


# ---------------------------------------------------------------- a real uvicorn server


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


async def _app(
    scope: dict[str, Any], receive: Callable[..., Any], send: Callable[..., Any]
) -> None:
    if scope["type"] == "http":
        await receive()
        if scope["path"].endswith("/boom/"):
            target = scope["path"] + "?" + scope["query_string"].decode("latin-1")
            msg = f"failed while routing {target}"
            raise RuntimeError(msg)
        await send({"type": "http.response.start", "status": 204, "headers": []})
        await send({"type": "http.response.body", "body": b""})
        return
    if scope["type"] != "websocket":
        return
    await receive()  # websocket.connect
    if scope["path"].endswith("/accept/"):
        await send({"type": "websocket.accept"})
        await send({"type": "websocket.close", "code": 1000})
    elif scope["path"].endswith("/deny/"):
        await send({"type": "websocket.http.response.start", "status": 401, "headers": []})
        await send({"type": "websocket.http.response.body", "body": b""})
    else:
        await send({"type": "websocket.close", "code": 4403})


@pytest.fixture
def captured_console() -> Iterator[io.StringIO]:
    """Point the configured console handler at a buffer for the duration of a test."""
    handler = next(h for h in logging.getLogger("uvicorn.access").handlers if h.name == "console")
    loggers = [logging.getLogger(name) for name in ("uvicorn.access", "uvicorn.error")]
    levels = [logger.level for logger in loggers]
    buffer = io.StringIO()
    previous = handler.setStream(buffer)  # type: ignore[attr-defined]
    for logger in loggers:
        logger.setLevel(logging.INFO)
    try:
        yield buffer
    finally:
        handler.setStream(previous)  # type: ignore[attr-defined]
        for logger, level in zip(loggers, levels, strict=True):
            logger.setLevel(level)


@pytest.fixture(params=["httptools", "h11"])
def uvicorn_server(request: pytest.FixtureRequest) -> Iterator[int]:
    """The production server: the image's flags, the WebSocket implementation of "auto"."""
    port = _free_port()
    config = uvicorn.Config(
        _app,
        host="127.0.0.1",
        port=port,
        http=request.param,
        ws="auto",
        ws_max_size=65536,
        server_header=False,
        lifespan="off",
        log_config=None,
        access_log=True,
    )
    server = uvicorn.Server(config)
    thread = threading.Thread(target=lambda: asyncio.run(server.serve()), daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        assert time.monotonic() < deadline, "uvicorn did not start"
        time.sleep(0.02)
    try:
        yield port
    finally:
        server.should_exit = True
        thread.join(timeout=10)


def _exchange(port: int, request: str) -> bytes:
    with socket.create_connection(("127.0.0.1", port), timeout=5) as conn:
        conn.sendall(request.encode("latin-1"))
        data = b""
        while b"\r\n\r\n" not in data:
            chunk = conn.recv(4096)
            if not chunk:
                break
            data += chunk
        return data


def _handshake(port: int, target: str) -> bytes:
    return _exchange(
        port,
        f"GET {target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\n"
        "Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\n"
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
    )


def _get(port: int, target: str) -> bytes:
    return _exchange(port, f"GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")


def _wait_for(buffer: io.StringIO, count: int) -> tuple[str, str]:
    """Return the raw output and its decoded events once ``count`` lines arrived."""
    deadline = time.monotonic() + 5
    while buffer.getvalue().count("\n") < count and time.monotonic() < deadline:
        time.sleep(0.02)
    raw = buffer.getvalue()
    events = [json.loads(line) for line in raw.splitlines() if line.strip()]
    return raw, "\n".join(str(event.get("event", "")) for event in events)


def test_real_uvicorn_handshakes_never_log_the_ticket(
    uvicorn_server: int, captured_console: io.StringIO
) -> None:
    port = uvicorn_server
    statuses = []
    for query in QUERIES:
        for outcome in ("accept", "reject", "deny"):
            response = _handshake(port, f"/ws/maps/m/{outcome}/?{query}")
            statuses.append(response.split(b"\r\n", 1)[0])
        _get(port, f"/api/v1/things/?{query}")

    raw, text = _wait_for(captured_console, len(QUERIES) * 4)

    assert b"HTTP/1.1 101 Switching Protocols" in statuses
    assert b"HTTP/1.1 403 Forbidden" in statuses
    assert any(status.startswith(b"HTTP/1.1 401") for status in statuses)
    assert TICKET not in raw
    assert f'"WebSocket /ws/maps/m/accept/{REDACTED}" [accepted]' in text
    assert f'"WebSocket /ws/maps/m/reject/{REDACTED}" 403' in text
    assert f'"WebSocket /ws/maps/m/deny/{REDACTED}" 401' in text
    assert f'"GET /api/v1/things/{REDACTED} HTTP/1.1" 204' in text


def test_real_uvicorn_error_paths_never_log_the_ticket(
    uvicorn_server: int, captured_console: io.StringIO
) -> None:
    response = _get(uvicorn_server, f"/api/v1/boom/?x='&ticket={TICKET}")

    raw, text = _wait_for(captured_console, 2)

    assert response.startswith(b"HTTP/1.1 500")
    assert "Exception in ASGI application" in text
    assert "failed while routing /api/v1/boom/" in raw
    assert TICKET not in raw


def test_structlog_events_through_the_console_handler_are_redacted(
    captured_console: io.StringIO,
) -> None:
    logger = structlog.get_logger("lattice.realtime")
    logger.warning("handshake.rejected", url=f"{MAP}?x='&ticket={TICKET}", query_string=TICKET)

    text = captured_console.getvalue()
    assert "handshake.rejected" in text
    assert TICKET not in text
