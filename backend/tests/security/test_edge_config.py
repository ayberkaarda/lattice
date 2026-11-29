"""Section 9, the edge: static checks of the nginx configuration in deploy/nginx.

The running edge is checked from the outside by deploy/nginx/check_edge.py and
check-csp.mjs (CI job ``edge``). These tests read the configuration itself, so
a header lost to nginx's ``add_header`` inheritance rule, a weakened CSP or a
body limit that drifts from Django's fails the ordinary backend test run.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

import pytest
from django.conf import settings

from tests.security.paths import NGINX

TEMPLATE = NGINX / "templates" / "default.conf.template"
SNIPPETS = NGINX / "snippets"

SPA_CSP = {
    "default-src": "'self'",
    "script-src": "'self'",
    "style-src": "'self' 'nonce-$request_id'",
    "img-src": "'self' data: blob:",
    "font-src": "'self'",
    "connect-src": "'self'",
    "manifest-src": "'self'",
    "object-src": "'none'",
    "base-uri": "'self'",
    "form-action": "'self'",
    "frame-ancestors": "'none'",
    "upgrade-insecure-requests": "",
}
PROXIED = ("= /api", "/api/", "= /healthz", "= /readyz", "/ws/")


@dataclass(frozen=True)
class Location:
    match: str
    body: str

    def directives(self, name: str) -> list[str]:
        return re.findall(rf"(?m)^\s*{name}\s+([^;]*);", self.body)


def _strip_comments(text: str) -> str:
    # A comment starts at a '#' at the start of a line or after whitespace; the
    # configuration has no such '#' inside a quoted value.
    return "\n".join(re.sub(r"(^|\s)#.*$", "", line) for line in text.splitlines())


def _block_end(text: str, start: int) -> int:
    """Return the index just past the brace that closes the block opened at ``start``."""
    depth = 0
    quote = ""
    for index in range(start, len(text)):
        char = text[index]
        if quote:
            if char == quote:
                quote = ""
        elif char in "'\"":
            quote = char
        elif char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return index + 1
    pytest.fail("unbalanced braces in the nginx template")


def _tls_server() -> str:
    """Return the body of the HTTPS server block (the plain-HTTP one only redirects)."""
    text = _strip_comments(TEMPLATE.read_text(encoding="utf-8"))
    for match in re.finditer(r"(?m)^server[ \t]*(\{)[ \t]*$", text):
        brace = match.start(1)
        body = text[brace + 1 : _block_end(text, brace) - 1]
        if re.search(r"(?m)^\s*listen 8443 ssl", body):
            return body
    pytest.fail("no HTTPS server block in the nginx template")


def _locations() -> list[Location]:
    text = _tls_server()
    found = []
    for match in re.finditer(r"(?m)^[ \t]*location[ \t]+(.*?)[ \t]*(\{)[ \t]*$", text):
        brace = match.start(2)
        found.append(Location(match.group(1), text[brace + 1 : _block_end(text, brace) - 1]))
    return found


def _location(match: str) -> Location:
    (location,) = [item for item in _locations() if item.match == match]
    return location


def _csp() -> dict[str, str]:
    text = _strip_comments((SNIPPETS / "csp.conf").read_text(encoding="utf-8"))
    (policy,) = re.findall(r'add_header Content-Security-Policy "([^"]*)" always;', text)
    directives = {}
    for part in policy.split(";"):
        name, _, value = part.strip().partition(" ")
        directives[name] = value.strip()
    return directives


def test_the_spa_policy_is_exactly_the_specified_one() -> None:
    assert _csp() == SPA_CSP


def test_the_spa_policy_allows_no_inline_scripts_or_eval() -> None:
    policy = " ".join(_csp().values())

    assert "unsafe-inline" not in policy
    assert "unsafe-eval" not in policy
    assert "unsafe-hashes" not in policy
    assert "strict-dynamic" not in policy


def test_the_document_gets_the_policy_and_a_per_request_nonce() -> None:
    index = _location("= /index.html")

    assert "/etc/nginx/snippets/csp.conf" in index.directives("include")
    assert "/etc/nginx/snippets/security-headers.conf" in index.directives("include")
    assert "'<app-root' '<app-root ngCspNonce=\"$request_id\"'" in index.directives("sub_filter")
    assert index.directives("sub_filter_once") == ["off"]
    assert index.directives("add_header") == ['Cache-Control "no-store" always']


def test_client_routes_fall_back_to_the_document_location() -> None:
    fallback = _location("/")

    assert fallback.directives("try_files") == ["$uri $uri/ /index.html"]


def test_every_location_that_adds_headers_repeats_the_security_headers() -> None:
    # nginx drops inherited add_header directives in a block that has its own.
    missing = [
        location.match
        for location in _locations()
        if location.directives("add_header")
        and "/etc/nginx/snippets/security-headers.conf" not in location.directives("include")
    ]

    assert missing == []


@pytest.mark.parametrize("match", PROXIED)
def test_proxied_locations_pass_the_backend_headers_through_untouched(match: str) -> None:
    location = _location(match)

    assert location.directives("proxy_pass") == ["http://lattice_backend"]
    assert location.directives("add_header") == []
    assert location.directives("proxy_hide_header") == []
    assert location.directives("more_clear_headers") == []
    assert location.directives("include") == ["/etc/nginx/snippets/proxy.conf"]


def test_the_proxy_snippet_neither_adds_nor_hides_headers() -> None:
    text = _strip_comments((SNIPPETS / "proxy.conf").read_text(encoding="utf-8"))

    assert not re.search(r"\b(add_header|proxy_hide_header|more_clear_headers)\b", text)
    assert "proxy_set_header X-Forwarded-For $remote_addr;" in text


def test_the_security_headers_snippet() -> None:
    text = _strip_comments((SNIPPETS / "security-headers.conf").read_text(encoding="utf-8"))
    headers = dict(re.findall(r'add_header (\S+) "([^"]*)" always;', text))

    assert headers["Referrer-Policy"] == "no-referrer"
    assert headers["X-Content-Type-Options"] == "nosniff"
    assert headers["X-Frame-Options"] == "DENY"
    assert headers["Strict-Transport-Security"].startswith("max-age=63072000")


def test_the_edge_body_limit_matches_django() -> None:
    text = _strip_comments((NGINX / "nginx.conf").read_text(encoding="utf-8"))
    (limit,) = re.findall(r"client_max_body_size\s+(\d+)k;", text)

    assert int(limit) * 1024 == settings.DATA_UPLOAD_MAX_MEMORY_SIZE == 262_144
    assert "server_tokens off;" in text
