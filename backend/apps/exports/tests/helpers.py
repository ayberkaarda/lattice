"""Helpers for the export tests: hand-built snapshots and a Markdown escape checker."""

from __future__ import annotations

import string
import unicodedata
import uuid
from typing import Any

from apps.exports.selectors import ExportSource
from apps.maps.selectors import Snapshot

MAP_ID = uuid.UUID("0190a0b0-0000-7000-8000-0000000000aa")
PUNCTUATION = frozenset(string.punctuation)


def node_id(index: int) -> uuid.UUID:
    """Return a fixed node id."""
    return uuid.UUID(int=(0x0190A0B0_0000_7000_8000_000000010000 + index))


def link_id(index: int) -> uuid.UUID:
    """Return a fixed link id."""
    return uuid.UUID(int=(0x0190A0B0_0000_7000_8000_000000020000 + index))


def node(  # noqa: PLR0913 - one argument per snapshot member
    index: int,
    parent: int | None,
    position: str,
    text: str,
    *,
    style: dict[str, str] | None = None,
    version: int = 1,
) -> dict[str, Any]:
    """Return a snapshot node row."""
    return {
        "id": node_id(index),
        "parent_id": None if parent is None else node_id(parent),
        "position": position,
        "text": text,
        "style": style or {},
        "version": version,
    }


def link(index: int, source: int, target: int, label: str | None = None) -> dict[str, Any]:
    """Return a snapshot link row."""
    return {
        "id": link_id(index),
        "source_id": node_id(source),
        "target_id": node_id(target),
        "label": label,
        "version": 1,
    }


def source(
    nodes: list[dict[str, Any]],
    links: list[dict[str, Any]] | None = None,
    *,
    title: str = "Plan",
    version: int = 7,
    settings: dict[str, Any] | None = None,
) -> ExportSource:
    """Return an export source over a hand-built snapshot."""
    return ExportSource(
        title=title,
        snapshot=Snapshot(
            map_id=MAP_ID,
            version=version,
            settings=settings or {},
            nodes=nodes,
            links=links or [],
        ),
    )


def chain(depth: int) -> list[dict[str, Any]]:
    """Return a root and ``depth - 1`` nodes, each the only child of the previous one."""
    return [node(0, None, "V", "level 0")] + [
        node(level, level - 1, "V", f"level {level}") for level in range(1, depth)
    ]


def unescape(text: str) -> str:
    r"""Undo backslash escapes, asserting that no ASCII punctuation is left bare.

    In CommonMark ``\X`` for ASCII punctuation ``X`` is the literal ``X``;
    any punctuation outside such a pair could start Markdown or HTML syntax.
    """
    out: list[str] = []
    index = 0
    while index < len(text):
        char = text[index]
        if char == "\\":
            assert index + 1 < len(text), f"dangling backslash in {text!r}"
            escaped = text[index + 1]
            assert escaped in PUNCTUATION, f"needless escape in {text!r}"
            out.append(escaped)
            index += 2
            continue
        assert char not in PUNCTUATION, f"bare {char!r} in {text!r}"
        out.append(char)
        index += 1
    return "".join(out)


# Independent statement of the export's text rule (specification of escape_markdown):
# line boundaries become spaces; Cc controls and bidi embedding/override/isolate
# controls are dropped; everything else is kept; surrounding whitespace is trimmed.
LINE_BREAKS = frozenset("\t\n\v\f\r\x1c\x1d\x1e\x85\u2028\u2029")
BIDI_CONTROLS = frozenset("\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069")


def normalised(text: str) -> str:
    """Return what an export must show for ``text``, character by character."""
    out: list[str] = []
    for char in text:
        if char in LINE_BREAKS:
            out.append(" ")
        elif unicodedata.category(char) == "Cc" or char in BIDI_CONTROLS:
            continue
        else:
            out.append(char)
    return "".join(out).strip()


def read(response: Any) -> bytes:  # noqa: ANN401 - test client responses
    """Return the body of a (streamed) test client response, consuming and closing it."""
    if response.streaming:
        return b"".join(response.streaming_content)
    return bytes(response.content)
