"""Section 9, browser sinks: a static scan of the Angular sources (non-test files).

User text reaches the page only through Angular's escaping interpolation and
property bindings; nothing writes HTML strings, evaluates code or bypasses the
sanitizer. Only the theme preference is kept in browser storage, so the access
token never is (asserted at runtime by auth.store.spec.ts as well).
"""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

from tests.security.paths import FRONTEND_SRC

if TYPE_CHECKING:
    from collections.abc import Iterator
    from pathlib import Path

HTML_SINKS = re.compile(
    r"innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment"
    r"|bypassSecurityTrust|DomSanitizer|\bsrcdoc\b"
)
CODE_SINKS = re.compile(r"\beval\s*\(|new\s+Function\s*\(|set(?:Timeout|Interval)\s*\(\s*['\"`]")
STORAGE = re.compile(r"\b(?:localStorage|sessionStorage|indexedDB|document\.cookie)\b")
#: The one reviewed use of browser storage: the light/dark theme choice.
STORAGE_ALLOWED = {"app/shared/theme/theme.ts"}


def _application_files() -> Iterator[Path]:
    for path in sorted(FRONTEND_SRC.rglob("*")):
        if path.suffix not in {".ts", ".html"} or not path.is_file():
            continue
        name = path.name
        if name.endswith((".spec.ts", ".bench.ts")) or "/testing/" in path.as_posix():
            continue
        yield path


def _hits(pattern: re.Pattern[str]) -> dict[str, list[int]]:
    hits: dict[str, list[int]] = {}
    for path in _application_files():
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if pattern.search(line):
                hits.setdefault(path.relative_to(FRONTEND_SRC).as_posix(), []).append(number)
    return hits


def test_the_scan_sees_the_application() -> None:
    files = {path.relative_to(FRONTEND_SRC).as_posix() for path in _application_files()}

    assert "app/core/auth/auth.store.ts" in files
    assert len(files) > 50


def test_no_html_string_sinks_or_sanitizer_bypass() -> None:
    assert _hits(HTML_SINKS) == {}


def test_no_code_evaluation() -> None:
    assert _hits(CODE_SINKS) == {}


def test_browser_storage_holds_only_the_theme_preference() -> None:
    assert set(_hits(STORAGE)) == STORAGE_ALLOWED
