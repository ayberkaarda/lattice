"""Checks a running edge (nginx in front of the backend) from the outside.

Standard library only. Usage:

    python deploy/nginx/check_edge.py --base https://localhost:58443 \
        --mailpit http://127.0.0.1:58025

The certificate is not verified, because the test stack uses a self-signed one.
Exits non-zero and prints every failed check.
"""

from __future__ import annotations

import argparse
import http.client
import http.cookiejar
import json
import re
import secrets
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

PASSWORD = "correct-horse-battery-staple-91"


class Checker:
    def __init__(
        self, base: str, mailpit: str | None, backend: str | None = None
    ) -> None:
        self.base = base.rstrip("/")
        self.mailpit = mailpit.rstrip("/") if mailpit else None
        self.backend = backend.rstrip("/") if backend else None
        self.failures: list[str] = []
        self.context = ssl.create_default_context()
        self.context.check_hostname = False
        self.context.verify_mode = ssl.CERT_NONE
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPSHandler(context=self.context),
            urllib.request.HTTPCookieProcessor(self.jar),
        )

    def check(self, name: str, ok: bool, detail: str = "") -> None:
        print(
            f"{'ok  ' if ok else 'FAIL'} {name}{' - ' + detail if detail and not ok else ''}"
        )
        if not ok:
            self.failures.append(name)

    def request(
        self,
        method: str,
        path: str,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, Any, bytes]:
        req = urllib.request.Request(  # noqa: S310
            self.base + path, data=body, method=method, headers=headers or {}
        )
        try:
            with self.opener.open(req, timeout=20) as response:
                return response.status, response.headers, response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.headers, error.read()

    def json_request(
        self,
        method: str,
        path: str,
        payload: dict[str, object] | None = None,
        **headers: str,
    ) -> tuple[int, Any, Any]:
        sent = {"Content-Type": "application/json", "Origin": self.base, **headers}
        body = json.dumps(payload).encode() if payload is not None else None
        status, response_headers, raw = self.request(method, path, body, sent)
        try:
            data = json.loads(raw) if raw else None
        except ValueError:
            data = None
        return status, response_headers, data

    # ------------------------------------------------------------ checks
    def static_site(self) -> None:
        status, headers, raw = self.request("GET", "/")
        html = raw.decode()
        self.check(
            "GET / is 200 html",
            status == 200 and "<app-root" in html,
            f"status {status}",
        )
        csp = headers.get("Content-Security-Policy", "")
        for directive in (
            "default-src 'self'",
            "script-src 'self'",
            "img-src 'self' data: blob:",
            "connect-src 'self'",
            "object-src 'none'",
            "base-uri 'self'",
            "form-action 'self'",
            "frame-ancestors 'none'",
        ):
            self.check(f"CSP has {directive}", directive in csp, csp)
        self.check("CSP has no unsafe-inline/unsafe-eval", "unsafe" not in csp, csp)
        nonce = re.search(r"style-src 'self' 'nonce-([0-9a-f]+)'", csp)
        self.check("CSP style-src carries a nonce", nonce is not None, csp)
        if nonce:
            self.check(
                "nonce is stamped into <app-root ngCspNonce>",
                f'ngCspNonce="{nonce.group(1)}"' in html,
            )
            _, other, _ = self.request("GET", "/")
            self.check(
                "nonce differs per response",
                other.get("Content-Security-Policy") != csp,
            )
        self.check(
            "no inline <script> in the document",
            re.search(r"<script(?![^>]*\ssrc=)", html) is None,
        )
        expected = {
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Cache-Control": "no-store",
        }
        for name, value in expected.items():
            self.check(
                f"index {name}: {value}",
                headers.get(name) == value,
                headers.get(name, ""),
            )
        self.check(
            "index has Strict-Transport-Security",
            "max-age=" in headers.get("Strict-Transport-Security", ""),
        )
        self.check(
            "server version hidden",
            "/" not in headers.get("Server", ""),
            headers.get("Server", ""),
        )

        status, headers, _ = self.request("GET", "/workspaces/some-slug/members")
        self.check(
            "client route falls back to index.html", status == 200, f"status {status}"
        )

        status, headers, _ = self.request("GET", "/config.json")
        self.check(
            "config.json is no-cache",
            status == 200 and headers.get("Cache-Control") == "no-cache",
            headers.get("Cache-Control", ""),
        )

        asset = re.search(r'(?:src|href)="(/?[^"/]+-[A-Za-z0-9_]{8}\.js)"', html)
        if asset:
            status, headers, _ = self.request("GET", "/" + asset.group(1).lstrip("/"))
            self.check(
                "hashed asset is immutable",
                status == 200 and "immutable" in headers.get("Cache-Control", ""),
                headers.get("Cache-Control", ""),
            )
        else:
            self.check("hashed asset found in index.html", False)

    def backend_routes(self) -> None:
        status, _, data = self.json_request("GET", "/readyz")
        self.check(
            "/readyz is 200",
            status == 200 and data and data.get("status") == "ok",
            f"{status} {data}",
        )
        status, _, data = self.json_request("GET", "/healthz")
        self.check("/healthz is 200", status == 200, str(status))

        status, headers, raw = self.request(
            "POST",
            "/api/v1/auth/login/",
            b"x" * (300 * 1024),
            {"Content-Type": "application/json", "Origin": self.base},
        )
        self.check("300 kB POST is rejected with 413", status == 413, str(status))
        try:
            problem = json.loads(raw)
        except ValueError:
            problem = {}
        self.check(
            "413 body is the backend's problem document",
            headers.get_content_type() == "application/problem+json"
            and problem
            == {
                "type": "urn:lattice:problem:limit-exceeded",
                "title": "Content Too Large",
                "status": 413,
                "detail": "The request body exceeds 262144 bytes.",
                "reason": "LIMIT_EXCEEDED",
                "instance": "/api/v1/auth/login/",
            },
            raw.decode(errors="replace"),
        )

        # WebSocket handshake over TLS: any answer from the backend proves the routing.
        parts = urllib.parse.urlsplit(self.base)
        connection = http.client.HTTPSConnection(
            parts.hostname, parts.port, context=self.context, timeout=10
        )
        connection.request(
            "GET",
            "/ws/",
            headers={
                "Connection": "Upgrade",
                "Upgrade": "websocket",
                "Sec-WebSocket-Version": "13",
                "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
                "Origin": self.base,
            },
        )
        response = connection.getresponse()
        response.read()
        content_type = (response.getheader("Content-Type") or "").split(";")[0].strip()
        # Only the backend can produce one of these: a completed handshake (101), a
        # problem document, or uvicorn's plain-text rejection of a WebSocket
        # request (403 when the realtime router refuses an unknown path or a
        # missing ticket). nginx itself answers this path with HTML (the SPA
        # fallback or its error pages), which does not count.
        reached_backend = (
            response.status == 101
            or content_type == "application/problem+json"
            or (content_type == "text/plain" and response.status in (403, 500))
        )
        self.check(
            "WebSocket upgrade request reaches the backend through /ws/",
            reached_backend,
            f"status {response.status}, content-type {content_type!r}",
        )
        print(f"     /ws/ answered {response.status}")
        connection.close()

    def forged_proxy_headers(self) -> None:
        """A client that reaches the backend directly cannot claim HTTPS.

        Only the edge address is trusted for X-Forwarded-*; any other peer's
        forged X-Forwarded-Proto is ignored, so production settings answer the
        plain-HTTP request on a non-exempt path with the HTTPS redirect.
        """
        if self.backend is None:
            return
        parts = urllib.parse.urlsplit(self.backend)
        connection = http.client.HTTPConnection(parts.hostname, parts.port, timeout=10)
        connection.request(
            "GET",
            "/api/v1/auth/me/",
            headers={"Host": "localhost", "X-Forwarded-Proto": "https"},
        )
        response = connection.getresponse()
        response.read()
        location = response.getheader("Location") or ""
        connection.close()
        self.check(
            "forged X-Forwarded-Proto straight to the backend gets the HTTPS redirect",
            response.status == 301 and location.startswith("https://"),
            f"status {response.status}, location {location!r}",
        )

    def account_flow(self) -> None:
        email = f"edge-{secrets.token_hex(4)}@example.com"
        status, _, _ = self.json_request(
            "POST",
            "/api/v1/auth/register/",
            {"email": email, "display_name": "Edge Check", "password": PASSWORD},
        )
        self.check("register is 202", status == 202, str(status))

        if self.mailpit is None:
            print("skip verification email in Mailpit (no --mailpit)")
        else:
            found = False
            for _ in range(20):
                with urllib.request.urlopen(
                    f"{self.mailpit}/api/v1/search?query=to:{email}", timeout=10
                ) as r:  # noqa: S310
                    found = json.load(r).get("messages_count", 0) > 0
                if found:
                    break
                time.sleep(0.5)
            self.check("verification email is visible in Mailpit", found)

        status, headers, data = self.json_request(
            "POST", "/api/v1/auth/login/", {"email": email, "password": PASSWORD}
        )
        cookies = headers.get_all("Set-Cookie") or []
        refresh = next((c for c in cookies if c.startswith("__Host-lattice_rt=")), "")
        self.check(
            "login is 200 with an access token",
            status == 200 and bool(data and data.get("access")),
            str(status),
        )
        self.check(
            "refresh cookie is __Host- HttpOnly Secure SameSite=Strict Path=/",
            all(
                flag in refresh
                for flag in ("HttpOnly", "Secure", "SameSite=Strict", "Path=/")
            )
            and "Domain" not in refresh,
            refresh.split("=")[0],
        )

        status, _, data = self.json_request(
            "POST", "/api/v1/auth/refresh/", None, **{"X-Lattice-CSRF": "1"}
        )
        self.check(
            "refresh with the cookie jar succeeds",
            status == 200 and bool(data and data.get("access")),
            str(status),
        )
        status, _, _ = self.json_request("POST", "/api/v1/auth/refresh/", None)
        self.check("refresh without the CSRF header is 403", status == 403, str(status))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--base", required=True, help="edge origin, e.g. https://localhost:58443"
    )
    parser.add_argument("--mailpit", help="Mailpit base URL (optional)")
    parser.add_argument(
        "--backend",
        help="backend URL that bypasses the edge (optional), e.g. http://127.0.0.1:58000",
    )
    args = parser.parse_args()

    checker = Checker(args.base, args.mailpit, args.backend)
    checker.static_site()
    checker.backend_routes()
    checker.forged_proxy_headers()
    checker.account_flow()
    if checker.failures:
        print(
            f"\n{len(checker.failures)} check(s) failed: {', '.join(checker.failures)}",
            file=sys.stderr,
        )
        return 1
    print("\nall edge checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
