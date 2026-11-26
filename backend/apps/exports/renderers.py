"""Pure export renderers: a map snapshot in, a Markdown or JSON document out.

Both always describe the complete live tree (per-user collapse state is not
part of a snapshot). Nothing here touches the database, the clock or the
request, so the same snapshot always gives the same document.

Documents are produced as a stream of UTF-8 chunks of about
:data:`CHUNK_BYTES` (:func:`markdown_chunks`, :func:`json_chunks`): the
only state kept besides the snapshot is the tree order and an index of links
per source node, so memory does not grow with the size of the output. Escaped
texts and link strings are built per line and dropped once encoded. Running a
stream twice gives the same bytes, which lets the caller measure a document
(:func:`measure`) before sending any of it.

Markdown is a nested bullet list, two spaces of indentation per level, with
every cross-link appended to its source node as ``→ [target text]`` (and the
label in parentheses). All user text goes through :func:`escape_markdown`:

* line boundaries (CR, LF, tab, VT, FF, the information separators
  U+001C-U+001E, NEL U+0085, LINE and PARAGRAPH SEPARATOR) become a space, so
  an item never spans lines;
* every other control character (C0, DEL, C1 U+0080-U+009F) and the bidi
  embedding, override and isolate controls (U+202A-U+202E, U+2066-U+2069) are
  dropped: they carry no visible text, C1 includes terminal control sequences
  and the bidi controls can make a line read differently from its bytes;
  other format characters (ZWJ in emoji sequences, LRM/RLM/ALM, soft hyphen)
  are kept because they belong to the text;
* surrounding whitespace is trimmed and every ASCII punctuation character is
  backslash-escaped (CommonMark renders each such escape literally), which
  rules out emphasis, links, images, headings, list markers, code, tables,
  raw HTML and entity references.

Trees are walked with an explicit stack, so depth is bounded by memory, not
by the interpreter's recursion limit.
"""

from __future__ import annotations

import json
import string
from typing import TYPE_CHECKING, Any, Final

from django.utils.text import slugify

if TYPE_CHECKING:
    import datetime as dt
    import uuid
    from collections.abc import Iterable, Iterator, Mapping, Sequence

    from apps.exports.selectors import ExportSource

# Version of the JSON export document. Raise it whenever an existing member is
# removed, renamed or changes type or meaning (readers branch on it); adding a
# new optional member keeps the version, so readers must ignore unknown members.
SCHEMA_VERSION: Final = 1
MARKDOWN_CONTENT_TYPE: Final = "text/markdown; charset=utf-8"
JSON_CONTENT_TYPE: Final = "application/json"
INDENT: Final = "  "
LINK_ARROW: Final = "→"
FILENAME_MAX_LENGTH: Final = 80
DEFAULT_FILENAME: Final = "map"
UNTITLED: Final = "Untitled map"
CHUNK_BYTES: Final = 64 * 1024

# Line boundaries (Python's str.splitlines set, plus tab) become one space.
_BREAKS: Final = (0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x1C, 0x1D, 0x1E, 0x85, 0x2028, 0x2029)
# Dropped: C0 controls, DEL, C1 controls, bidi embeddings, overrides and isolates.
_DROPPED: Final = (
    *range(0x20),
    *range(0x7F, 0xA0),
    *range(0x202A, 0x202F),
    *range(0x2066, 0x206A),
)
_FLATTEN: Final[dict[int, str | None]] = dict.fromkeys(_DROPPED) | dict.fromkeys(_BREAKS, " ")
_ESCAPES: Final = str.maketrans({char: "\\" + char for char in string.punctuation})


def escape_markdown(text: str) -> str:
    """Return ``text`` as inline Markdown that renders exactly as its visible text.

    The result is one line without leading or trailing whitespace in which
    no character has a Markdown or HTML meaning (rules in the module doc).
    """
    return text.translate(_FLATTEN).strip().translate(_ESCAPES)


def _children(
    nodes: Sequence[Mapping[str, Any]],
) -> dict[uuid.UUID | None, list[Mapping[str, Any]]]:
    children: dict[uuid.UUID | None, list[Mapping[str, Any]]] = {}
    for node in nodes:
        children.setdefault(node["parent_id"], []).append(node)
    for siblings in children.values():
        # Keys are ASCII, so code-point order is the byte order of COLLATE "C".
        siblings.sort(key=lambda node: node["position"])
    return children


def tree_order(nodes: Sequence[Mapping[str, Any]]) -> Iterator[tuple[Mapping[str, Any], int]]:
    """Yield ``(node, depth)`` depth-first from the root, siblings in key order.

    Only nodes reachable from the root are visited (a snapshot holds live
    nodes only, and a live node always has a live parent).
    """
    children = _children(nodes)
    stack = [(root, 0) for root in reversed(children.get(None, []))]
    while stack:
        node, depth = stack.pop()
        yield node, depth
        stack.extend((child, depth + 1) for child in reversed(children.get(node["id"], [])))


def _chunked(pieces: Iterable[str]) -> Iterator[bytes]:
    """Encode text pieces and group them into chunks of about :data:`CHUNK_BYTES`."""
    buffer: list[bytes] = []
    size = 0
    for piece in pieces:
        data = piece.encode()
        buffer.append(data)
        size += len(data)
        if size >= CHUNK_BYTES:
            yield b"".join(buffer)
            buffer, size = [], 0
    if buffer:
        yield b"".join(buffer)


def _markdown_pieces(source: ExportSource) -> Iterator[str]:
    snap = source.snapshot
    ordered = list(tree_order(snap.nodes))
    by_id = {node["id"]: node for node, _ in ordered}
    outgoing: dict[uuid.UUID, list[Mapping[str, Any]]] = {}
    for link in snap.links:
        if link["source_id"] in by_id and link["target_id"] in by_id:
            outgoing.setdefault(link["source_id"], []).append(link)
    yield f"# {escape_markdown(source.title) or UNTITLED}\n\n"
    for node, depth in ordered:
        text = escape_markdown(node["text"])
        links = outgoing.get(node["id"], [])
        if not text and not links:
            yield f"{INDENT * depth}-\n"
            continue
        yield f"{INDENT * depth}- {text}"
        separator = " " if text else ""
        for cross_link in links:
            target = escape_markdown(by_id[cross_link["target_id"]]["text"])
            yield f"{separator}{LINK_ARROW} [{target}]"
            label = escape_markdown(cross_link["label"] or "")
            if label:
                yield f" ({label})"
            separator = " "
        yield "\n"


def markdown_chunks(source: ExportSource) -> Iterator[bytes]:
    """Render a map as Markdown (title heading and nested bullets), in chunks."""
    return _chunked(_markdown_pieces(source))


def to_markdown(source: ExportSource) -> str:
    """Render a map as one Markdown string (for small documents and tests)."""
    return b"".join(markdown_chunks(source)).decode()


def _stamp(exported_at: dt.datetime) -> str:
    stamp = exported_at.isoformat()
    if stamp.endswith("+00:00"):
        stamp = stamp.removesuffix("+00:00") + "Z"
    return stamp


def _node_row(node: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": str(node["id"]),
        "parent_id": None if node["parent_id"] is None else str(node["parent_id"]),
        "position": node["position"],
        "text": node["text"],
        "style": node["style"],
        "version": node["version"],
    }


def _link_row(link: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": str(link["id"]),
        "source_id": str(link["source_id"]),
        "target_id": str(link["target_id"]),
        "label": link["label"],
        "version": link["version"],
    }


def _head(source: ExportSource, exported_at: dt.datetime) -> dict[str, Any]:
    snap = source.snapshot
    return {
        "schema_version": SCHEMA_VERSION,
        "exported_at": _stamp(exported_at),
        "map_id": str(snap.map_id),
        "title": source.title,
        "version": snap.version,
        "settings": snap.settings,
    }


def to_json(source: ExportSource, *, exported_at: dt.datetime) -> dict[str, Any]:
    """Render a map as a JSON-ready document: the snapshot plus export metadata."""
    return {
        **_head(source, exported_at),
        "nodes": [_node_row(node) for node in source.snapshot.nodes],
        "links": [_link_row(link) for link in source.snapshot.links],
    }


def _dump(value: object) -> str:
    return json.dumps(value, ensure_ascii=False)


def _json_list(name: str, rows: Iterator[dict[str, Any]], *, last: bool) -> Iterator[str]:
    yield f"  {_dump(name)}: ["
    separator = "\n"
    for row in rows:
        yield f"{separator}    {_dump(row)}"
        separator = ",\n"
    yield ("\n  ]" if separator == ",\n" else "]") + ("\n" if last else ",\n")


def _json_pieces(source: ExportSource, exported_at: dt.datetime) -> Iterator[str]:
    yield "{\n"
    for name, value in _head(source, exported_at).items():
        yield f"  {_dump(name)}: {_dump(value)},\n"
    yield from _json_list("nodes", map(_node_row, source.snapshot.nodes), last=False)
    yield from _json_list("links", map(_link_row, source.snapshot.links), last=True)
    yield "}\n"


def json_chunks(source: ExportSource, *, exported_at: dt.datetime) -> Iterator[bytes]:
    """Render :func:`to_json`'s document as UTF-8 JSON, one row per line, in chunks."""
    return _chunked(_json_pieces(source, exported_at))


def measure(chunks: Iterable[bytes], *, limit: int | None = None) -> int:
    """Return the total size of a stream of chunks, keeping none of them.

    With ``limit``, stop as soon as the total exceeds it (the result is then
    some size above ``limit``), so refusing a huge document stays cheap.
    """
    total = 0
    for chunk in chunks:
        total += len(chunk)
        if limit is not None and total > limit:
            break
    return total


def filename(title: str, extension: str) -> str:
    """Return a safe ASCII download name for a map title."""
    stem = slugify(title)[:FILENAME_MAX_LENGTH].strip("-_") or DEFAULT_FILENAME
    return f"{stem}.{extension}"
