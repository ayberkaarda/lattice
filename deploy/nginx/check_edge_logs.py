"""Checks that the edge never writes query strings into its logs.

Standard library only. Starts a throwaway container from an edge image whose
upstream refuses connections, sends a WebSocket handshake that carries a
sentinel ticket (and REST requests with sentinel query strings), then reads
the container's stdout (access log) and stderr (error log) and fails if a
sentinel appears in either stream. It also checks that the failure is still
diagnosable from the access log (status and upstream address). The container
is always removed.

Usage:

    python deploy/nginx/check_edge_logs.py --image lattice-edge:test
"""

from __future__ import annotations

import argparse
import secrets
import socket
import ssl
import subprocess
import sys
import time

#: Nothing listens on the discard port inside the edge container, so every
#: proxied request fails with "connection refused".
REFUSING_UPSTREAM = "127.0.0.1:9"


def docker(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["docker", *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=check,
    )


def tls_context() -> ssl.SSLContext:
    # The edge-selfsigned image generates its own certificate at start.
    context = ssl.create_default_context()
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    context.set_alpn_protocols(["http/1.1"])
    return context


def send(port: int, request: str) -> str:
    """Send one raw HTTP/1.1 request and return the status line."""
    with (
        socket.create_connection(("127.0.0.1", port), timeout=10) as raw,
        tls_context().wrap_socket(raw, server_hostname="localhost") as conn,
    ):
        conn.sendall(request.encode("latin-1"))
        data = b""
        while b"\r\n" not in data:
            chunk = conn.recv(4096)
            if not chunk:
                break
            data += chunk
    return data.split(b"\r\n", 1)[0].decode("latin-1")


def websocket_handshake(port: int, target: str) -> str:
    return send(
        port,
        f"GET {target} HTTP/1.1\r\n"
        f"Host: localhost:{port}\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        "Sec-WebSocket-Version: 13\r\n"
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
        f"Origin: https://localhost:{port}\r\n"
        "\r\n",
    )


def plain_get(port: int, target: str) -> str:
    return send(
        port,
        f"GET {target} HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n",
    )


def wait_until_serving(port: int, deadline: float) -> None:
    while time.monotonic() < deadline:
        try:
            plain_get(port, "/config.json")
        except OSError:
            time.sleep(0.5)
        else:
            return
    raise SystemExit("FAIL edge did not start serving HTTPS in time")


def published_port(name: str) -> int:
    mapping = docker("port", name, "8443/tcp").stdout.strip().splitlines()[0]
    return int(mapping.rsplit(":", 1)[1])


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--image", default="lattice-edge:test", help="edge image to run"
    )
    parser.add_argument(
        "--timeout", type=float, default=60.0, help="start-up timeout (s)"
    )
    args = parser.parse_args()

    name = f"lattice-edge-logcheck-{secrets.token_hex(4)}"
    ticket = f"sentinel{secrets.token_hex(12)}"
    query = f"sentinel{secrets.token_hex(12)}"
    sentinels = (ticket, query)
    map_id = "00000000-0000-4000-8000-000000000000"
    requests = (
        (
            "ws plain",
            lambda p: websocket_handshake(p, f"/ws/maps/{map_id}/?ticket={ticket}"),
        ),
        (
            "ws quote before ticket",
            lambda p: websocket_handshake(
                p, f"/ws/maps/{map_id}/?x='\"&ticket={ticket}"
            ),
        ),
        (
            "ws encoded delimiters",
            lambda p: websocket_handshake(
                p, f"/ws/maps/{map_id}/?a=%26%3F%20&ticket={ticket}&b=1"
            ),
        ),
        ("api query", lambda p: plain_get(p, f"/api/v1/workspaces/?cursor={query}")),
        ("health query", lambda p: plain_get(p, f"/readyz?probe={query}")),
    )

    failures: list[str] = []

    def check(label: str, ok: bool, detail: str = "") -> None:
        print(
            f"{'ok  ' if ok else 'FAIL'} {label}{' - ' + detail if detail and not ok else ''}"
        )
        if not ok:
            failures.append(label)

    docker(
        "run",
        "--detach",
        "--name",
        name,
        "--env",
        f"BACKEND_UPSTREAM={REFUSING_UPSTREAM}",
        "--publish",
        "127.0.0.1::8443",
        # Same runtime hardening as the edge service of compose.test.yaml.
        "--tmpfs",
        "/run/edge-tls:uid=101,gid=101,mode=0700",
        "--tmpfs",
        "/tmp:uid=101,gid=101,mode=1777",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges:true",
        args.image,
    )
    try:
        port = published_port(name)
        wait_until_serving(port, time.monotonic() + args.timeout)
        for label, request in requests:
            status = request(port)
            check(
                f"{label}: upstream failure answered with 502",
                " 502 " in f"{status} ",
                status,
            )
        # Let nginx flush both streams.
        time.sleep(1.0)
        logs = docker("logs", name)
        access, errors = logs.stdout, logs.stderr
        for stream, text in (
            ("access log (stdout)", access),
            ("error log (stderr)", errors),
        ):
            leaked = [s for s in sentinels if s in text]
            check(f"{stream} carries no query string", not leaked, f"leaked: {leaked}")
            check(
                f"{stream} carries no '?'-query of a proxied target",
                "?ticket" not in text,
            )
        ws_lines = [
            line for line in access.splitlines() if f"/ws/maps/{map_id}/" in line
        ]
        check(
            "access log records each WebSocket handshake",
            len(ws_lines) == 3,
            str(ws_lines),
        )
        check(
            "access log keeps the upstream diagnostics",
            all(" 502 " in line and REFUSING_UPSTREAM in line for line in ws_lines),
            str(ws_lines),
        )
        if failures:
            print("---- access log (stdout)\n" + access)
            print("---- error log (stderr)\n" + errors)
    finally:
        docker("rm", "--force", "--volumes", name, check=False)

    if failures:
        print(f"{len(failures)} check(s) failed", file=sys.stderr)
        return 1
    print("all edge log checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
