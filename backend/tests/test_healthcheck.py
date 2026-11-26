import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import TYPE_CHECKING, ClassVar

import pytest
from django.test import Client, override_settings

from common import healthcheck

if TYPE_CHECKING:
    from collections.abc import Iterator


@pytest.mark.parametrize(
    ("allowed_hosts", "expected"),
    [
        ("api.example.com", "api.example.com"),
        (" api.example.com , other.example.com", "api.example.com"),
        (".example.com", "example.com"),
        ("*", "localhost"),
        ("*,api.example.com", "api.example.com"),
        ("", "localhost"),
        (" , ", "localhost"),
    ],
)
def test_probe_host_comes_from_allowed_hosts(allowed_hosts: str, expected: str) -> None:
    assert healthcheck.probe_host(allowed_hosts) == expected


@override_settings(ALLOWED_HOSTS=["api.example.com"])
def test_loopback_host_is_rejected_but_probe_host_is_accepted(client: Client) -> None:
    rejected = client.get("/healthz", headers={"Host": "127.0.0.1:8000"})
    accepted = client.get("/healthz", headers={"Host": healthcheck.probe_host("api.example.com")})

    assert rejected.status_code == 400
    assert accepted.status_code == 200


class _Recorder(BaseHTTPRequestHandler):
    status: ClassVar[HTTPStatus] = HTTPStatus.OK
    hosts: ClassVar[list[str | None]] = []

    def do_GET(self) -> None:
        type(self).hosts.append(self.headers.get("Host"))
        self.send_response(type(self).status)
        self.end_headers()

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002  (stdlib signature)
        """Keep the test output quiet."""


@pytest.fixture
def server() -> Iterator[tuple[str, type[_Recorder]]]:
    handler = type("Handler", (_Recorder,), {"hosts": [], "status": HTTPStatus.OK})
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{httpd.server_address[1]}/healthz", handler
    httpd.shutdown()
    httpd.server_close()
    thread.join()


def test_main_succeeds_and_sends_configured_host(
    server: tuple[str, type[_Recorder]], monkeypatch: pytest.MonkeyPatch
) -> None:
    url, handler = server
    monkeypatch.setenv("LATTICE_ALLOWED_HOSTS", "api.example.com")

    assert healthcheck.main(url) == 0
    assert handler.hosts == ["api.example.com"]


def test_main_fails_on_error_status(
    server: tuple[str, type[_Recorder]], monkeypatch: pytest.MonkeyPatch
) -> None:
    url, handler = server
    handler.status = HTTPStatus.BAD_REQUEST
    monkeypatch.setenv("LATTICE_ALLOWED_HOSTS", "api.example.com")

    assert healthcheck.main(url) == 1


def test_main_fails_when_nothing_listens(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("LATTICE_ALLOWED_HOSTS", raising=False)

    assert healthcheck.main("http://127.0.0.1:9/healthz") == 1
