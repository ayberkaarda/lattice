"""The REST body cap is enforced at the ASGI layer, before Django buffers or DRF parses."""

from __future__ import annotations

import asyncio
import json
from typing import TYPE_CHECKING, Any

import pytest
from rest_framework.parsers import JSONParser

from apps.accounts import services
from config import asgi

if TYPE_CHECKING:
    from collections.abc import Mapping

pytestmark = pytest.mark.django_db(transaction=True)

LIMIT = 256 * 1024
LOGIN_PATH = "/api/v1/auth/login/"


def _body(padding: int) -> bytes:
    return json.dumps(
        {"email": "a@example.com", "password": "wrong password!", "padding": "x" * padding}
    ).encode()


def _scope(headers: list[tuple[bytes, bytes]]) -> dict[str, Any]:
    return {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": LOGIN_PATH,
        "raw_path": LOGIN_PATH.encode(),
        "query_string": b"",
        "root_path": "",
        "headers": [(b"host", b"testserver"), (b"content-type", b"application/json"), *headers],
        "client": ("10.0.0.1", 50000),
        "server": ("testserver", 80),
    }


def _run(scope: dict[str, Any], chunks: list[bytes]) -> list[dict[str, Any]]:
    messages = [
        {"type": "http.request", "body": chunk, "more_body": index < len(chunks) - 1}
        for index, chunk in enumerate(chunks)
    ]
    sent: list[dict[str, Any]] = []

    async def receive() -> dict[str, Any]:
        if messages:
            return messages.pop(0)
        await asyncio.sleep(3600)
        return {"type": "http.disconnect"}

    async def send(message: Mapping[str, Any]) -> None:
        sent.append(dict(message))

    asyncio.run(asgi.application(scope, receive, send))
    return sent


def _status(sent: list[dict[str, Any]]) -> int:
    return int(next(m for m in sent if m["type"] == "http.response.start")["status"])


@pytest.fixture
def parse_calls(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    calls: list[str] = []
    real_parse = JSONParser.parse
    real_log_in = services.log_in

    def parse(self: JSONParser, *args: Any, **kwargs: Any) -> Any:  # noqa: ANN401
        calls.append("parse")
        return real_parse(self, *args, **kwargs)

    def log_in(**kwargs: Any) -> Any:  # noqa: ANN401
        calls.append("log_in")
        return real_log_in(**kwargs)

    monkeypatch.setattr(JSONParser, "parse", parse)
    monkeypatch.setattr(services, "log_in", log_in)
    return calls


def test_declared_oversized_body_is_rejected_unread(parse_calls: list[str]) -> None:
    body = _body(LIMIT)
    scope = _scope([(b"content-length", str(len(body)).encode())])

    sent = _run(scope, [body])

    assert _status(sent) == 413
    problem = json.loads(sent[-1]["body"])
    assert problem["reason"] == "LIMIT_EXCEEDED"
    assert parse_calls == []


def test_streamed_oversized_body_is_cut_off(parse_calls: list[str]) -> None:
    body = _body(LIMIT)
    chunks = [body[i : i + 65536] for i in range(0, len(body), 65536)]

    sent = _run(_scope([]), chunks)

    assert _status(sent) == 413
    assert [m["type"] for m in sent] == ["http.response.start", "http.response.body"]
    assert parse_calls == []


def test_lying_content_length_is_cut_off(parse_calls: list[str]) -> None:
    body = _body(LIMIT)
    chunks = [body[i : i + 65536] for i in range(0, len(body), 65536)]

    sent = _run(_scope([(b"content-length", b"100")]), chunks)

    assert _status(sent) == 413
    assert parse_calls == []


def test_malformed_content_length_is_rejected(parse_calls: list[str]) -> None:
    sent = _run(_scope([(b"content-length", b"12abc")]), [b"{}"])

    assert _status(sent) == 400
    assert parse_calls == []


def test_bodies_within_the_limit_reach_the_view(parse_calls: list[str]) -> None:
    body = _body(1000)

    sent = _run(_scope([(b"content-length", str(len(body)).encode())]), [body[:500], body[500:]])

    assert _status(sent) == 401
    assert parse_calls == ["parse", "log_in"]


def test_streamed_bodies_within_the_limit_are_not_cut_off() -> None:
    body = _body(1000)

    sent = _run(_scope([]), [body[:500], body[500:]])

    # Django reads no body without Content-Length, so the view sees an empty one.
    assert _status(sent) == 422


def test_non_http_scopes_pass_through() -> None:
    received: list[str] = []

    async def inner(scope: dict[str, Any], _receive: Any, _send: Any) -> None:  # noqa: ANN401
        received.append(scope["type"])

    from common.asgi import BodySizeLimitMiddleware  # noqa: PLC0415

    asyncio.run(BodySizeLimitMiddleware(inner, max_body_bytes=10)({"type": "lifespan"}, None, None))  # type: ignore[arg-type]

    assert received == ["lifespan"]


def test_middleware_passes_other_messages_and_drops_late_sends() -> None:
    from common.asgi import BodySizeLimitMiddleware  # noqa: PLC0415

    seen: list[str] = []
    sent: list[dict[str, Any]] = []
    incoming = [
        {"type": "http.request", "body": b"x" * 8, "more_body": True},
        {"type": "http.request", "body": b"x" * 8, "more_body": False},
    ]

    async def inner(_scope: dict[str, Any], receive: Any, send: Any) -> None:  # noqa: ANN401
        seen.append((await receive())["type"])
        seen.append((await receive())["type"])
        seen.append((await receive())["type"])
        await send({"type": "http.response.start", "status": 200, "headers": []})

    async def receive() -> dict[str, Any]:
        return incoming.pop(0) if incoming else {"type": "http.disconnect"}

    async def send(message: Mapping[str, Any]) -> None:
        sent.append(dict(message))

    app = BodySizeLimitMiddleware(inner, max_body_bytes=10)
    asyncio.run(app(_scope([]), receive, send))

    # The second chunk crosses the cap: the app sees a disconnect from then on,
    # and its own late response is dropped after the 413.
    assert seen == ["http.request", "http.disconnect", "http.disconnect"]
    assert [m.get("status") for m in sent if m["type"] == "http.response.start"] == [413]


def test_middleware_forwards_disconnects_within_the_limit() -> None:
    from common.asgi import BodySizeLimitMiddleware  # noqa: PLC0415

    seen: list[str] = []

    async def inner(_scope: dict[str, Any], receive: Any, _send: Any) -> None:  # noqa: ANN401
        seen.append((await receive())["type"])

    async def receive() -> dict[str, Any]:
        return {"type": "http.disconnect"}

    async def send(_message: Mapping[str, Any]) -> None:
        return None

    asyncio.run(BodySizeLimitMiddleware(inner, max_body_bytes=10)(_scope([]), receive, send))

    assert seen == ["http.disconnect"]


@pytest.mark.parametrize(
    ("length", "status"),
    [("9" * 5000, 413), ("0" * 5000 + "12", 400), ("99999999999999999999999", 413)],
)
def test_absurd_content_length_values_get_problem_responses(
    parse_calls: list[str], length: str, status: int
) -> None:
    sent = _run(_scope([(b"content-length", length.encode())]), [b"{}"])

    assert _status(sent) == status
    assert parse_calls == []
