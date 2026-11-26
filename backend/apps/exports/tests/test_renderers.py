"""The pure renderers: golden documents, escaping, ordering and very large trees."""

from __future__ import annotations

import datetime as dt
import json
import sys
from typing import TYPE_CHECKING

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from apps.exports import renderers
from apps.exports.tests.helpers import (
    MAP_ID,
    chain,
    link,
    link_id,
    node,
    node_id,
    normalised,
    source,
    unescape,
)

if TYPE_CHECKING:
    from apps.exports.selectors import ExportSource

EXPORTED_AT = dt.datetime(2026, 11, 26, 9, 30, 15, 123456, tzinfo=dt.UTC)


def _roadmap() -> ExportSource:
    return source(
        [
            # Deliberately out of order: the renderer orders by parent and key.
            node(4, 2, "V", "API"),
            node(2, 0, "k", "Build"),
            node(0, None, "V", "Roadmap", style={"icon": "star"}),
            node(3, 1, "V", "Interviews", style={"color": "#3b82f6"}, version=3),
            node(1, 0, "V", "Research"),
        ],
        [link(0, 3, 4, "feeds"), link(1, 4, 1)],
        title="Roadmap",
        settings={"layout": "radial"},
    )


GOLDEN_MARKDOWN = """\
# Roadmap

- Roadmap
  - Research
    - Interviews → [API] (feeds)
  - Build
    - API → [Research]
"""


def test_markdown_golden() -> None:
    assert renderers.to_markdown(_roadmap()) == GOLDEN_MARKDOWN


def test_json_golden() -> None:
    document = renderers.to_json(_roadmap(), exported_at=EXPORTED_AT)

    assert document == {
        "schema_version": 1,
        "exported_at": "2026-11-26T09:30:15.123456Z",
        "map_id": str(MAP_ID),
        "title": "Roadmap",
        "version": 7,
        "settings": {"layout": "radial"},
        "nodes": [
            {
                "id": str(node_id(4)),
                "parent_id": str(node_id(2)),
                "position": "V",
                "text": "API",
                "style": {},
                "version": 1,
            },
            {
                "id": str(node_id(2)),
                "parent_id": str(node_id(0)),
                "position": "k",
                "text": "Build",
                "style": {},
                "version": 1,
            },
            {
                "id": str(node_id(0)),
                "parent_id": None,
                "position": "V",
                "text": "Roadmap",
                "style": {"icon": "star"},
                "version": 1,
            },
            {
                "id": str(node_id(3)),
                "parent_id": str(node_id(1)),
                "position": "V",
                "text": "Interviews",
                "style": {"color": "#3b82f6"},
                "version": 3,
            },
            {
                "id": str(node_id(1)),
                "parent_id": str(node_id(0)),
                "position": "V",
                "text": "Research",
                "style": {},
                "version": 1,
            },
        ],
        "links": [
            {
                "id": str(link_id(0)),
                "source_id": str(node_id(3)),
                "target_id": str(node_id(4)),
                "label": "feeds",
                "version": 1,
            },
            {
                "id": str(link_id(1)),
                "source_id": str(node_id(4)),
                "target_id": str(node_id(1)),
                "label": None,
                "version": 1,
            },
        ],
    }
    # Plain JSON types only.
    assert json.loads(json.dumps(document)) == document


def test_json_keeps_a_non_utc_offset() -> None:
    later = EXPORTED_AT.astimezone(dt.timezone(dt.timedelta(hours=3)))

    document = renderers.to_json(_roadmap(), exported_at=later)

    assert document["exported_at"] == "2026-11-26T12:30:15.123456+03:00"


def test_siblings_follow_byte_order_of_their_keys() -> None:
    # COLLATE "C": digits < upper case < lower case.
    nodes = [
        node(0, None, "V", "root"),
        node(1, 0, "a", "lower"),
        node(2, 0, "Z", "upper"),
        node(3, 0, "9", "digit"),
        node(4, 0, "Za", "upper-a"),
    ]

    lines = renderers.to_markdown(source(nodes)).splitlines()

    assert lines[3:] == ["  - digit", "  - upper", "  - upper\\-a", "  - lower"]


def test_several_links_of_one_node_follow_the_snapshot_order() -> None:
    nodes = [node(0, None, "V", "root"), node(1, 0, "V", "a"), node(2, 0, "k", "b")]
    links = [link(0, 0, 2, "second"), link(1, 0, 1)]

    lines = renderers.to_markdown(source(nodes, links)).splitlines()

    assert lines[2] == "- root → [b] (second) → [a]"


def test_unreachable_nodes_and_their_links_are_left_out() -> None:
    nodes = [node(0, None, "V", "root"), node(1, 0, "V", "kept"), node(2, 9, "V", "orphan")]
    links = [link(0, 1, 2), link(1, 2, 1), link(2, 1, 0, "")]

    markdown = renderers.to_markdown(source(nodes, links))

    assert markdown == "# Plan\n\n- root\n  - kept → [root]\n"


def test_an_empty_node_text_is_an_empty_item() -> None:
    nodes = [node(0, None, "V", "root"), node(1, 0, "V", "  \n "), node(2, 1, "V", "leaf")]

    markdown = renderers.to_markdown(source(nodes))

    assert markdown == "# Plan\n\n- root\n  -\n    - leaf\n"


def test_a_title_without_visible_text_gets_a_placeholder() -> None:
    markdown = renderers.to_markdown(source([node(0, None, "V", "x")], title="\x00\n"))

    assert markdown.startswith("# Untitled map\n")


def test_a_snapshot_without_nodes_renders_the_heading_only() -> None:
    assert renderers.to_markdown(source([])) == "# Plan\n\n"


# ---------------------------------------------------------------- escaping

HOSTILE = [
    "<script>alert(1)</script>",
    '<img src=x onerror="alert(1)">',
    "[click](javascript:alert(1))",
    "![pixel](https://evil.example/p.png)",
    "<https://evil.example>",
    "# not a heading",
    "1. not a list",
    "- not a list",
    "+ not a list",
    "> not a quote",
    "**bold** __bold__ *em* _em_ ~~strike~~",
    "`code` ```fence```",
    "| a | b |\n|---|---|",
    "&lt;b&gt; &#60; &#x3C; &amp;",
    "back\\slash \\[ \\",
    "[ref]: https://evil.example",
    "line one\nline two",
    "crlf\r\n# heading",
    "separator\u2028- item\u2029> quote",
    "tab\tand\vvertical\fform\x1cfile",
    "nul\x00bell\x07escape\x1bdel\x7f",
    "c1\x9b31m csi\x85nel",
    "bidi\u202egnp.exe\u2066x\u2069",
    "    indented code",
    "===\n---",
    "trailing   ",
    "x" * 5000,
    "→ [fake link] (label)",
]


@pytest.mark.parametrize("text", HOSTILE)
def test_hostile_text_cannot_open_markdown_or_html_structure(text: str) -> None:
    escaped = renderers.escape_markdown(text)

    assert "\n" not in escaped
    assert "\r" not in escaped
    assert escaped == escaped.strip()
    unescape(escaped)  # no bare ASCII punctuation anywhere


@pytest.mark.parametrize("text", HOSTILE)
def test_hostile_text_stays_on_its_own_item_line(text: str) -> None:
    nodes = [node(0, None, "V", text), node(1, 0, "V", text), node(2, 1, "V", "leaf")]
    links = [link(0, 2, 1, text[:200])]

    lines = renderers.to_markdown(source(nodes, links, title=text)).splitlines()

    escaped = renderers.escape_markdown(text)
    label = renderers.escape_markdown(text[:200])
    assert lines == [
        f"# {escaped or 'Untitled map'}",
        "",
        f"- {escaped}".rstrip(),
        f"  - {escaped}".rstrip(),
        f"    - leaf → [{escaped}]" + (f" ({label})" if label else ""),
    ]


def test_escaping_keeps_every_visible_character() -> None:
    text = "a*b_c [d](e) <f> #g `h` &i; \\j é中\U0001f600"

    assert unescape(renderers.escape_markdown(text)) == text


def test_a_very_long_line_is_kept_whole() -> None:
    text = "word " * 2000

    markdown = renderers.to_markdown(source([node(0, None, "V", text)]))

    assert markdown.splitlines()[2] == "- " + text.strip()


@settings(derandomize=True, database=None, deadline=None, max_examples=300)
@given(st.text(max_size=300))
def test_escaping_is_lossless_up_to_whitespace_and_controls(text: str) -> None:
    assert unescape(renderers.escape_markdown(text)) == normalised(text)


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("a\x85b", "a b"),  # NEL is a line break
        ("a\x80\x9b31mb\x9f", "a31mb"),  # C1 controls (here CSI) are dropped
        ("safe\u202etxt.exe", "safetxt.exe"),  # bidi override
        ("\u2066x\u2067y\u2068z\u2069\u202a\u202b\u202c\u202d", "xyz"),  # embeddings, isolates
        ("a\u2028b\u2029c", "a b c"),  # line and paragraph separators
        ("\u200d\u200e\u200f\u061c\u00ad", "\u200d\u200e\u200f\u061c\u00ad"),  # kept marks
        ("\x1c\x1d\x1e x", "x"),
        ("emoji \U0001f468\u200d\U0001f469 ok", "emoji \U0001f468\u200d\U0001f469 ok"),
    ],
)
def test_unicode_controls_are_flattened_or_dropped(text: str, expected: str) -> None:
    assert unescape(renderers.escape_markdown(text)) == expected


@settings(derandomize=True, database=None, deadline=None, max_examples=300)
@given(st.text(alphabet=st.characters(codec="utf-8"), min_size=1, max_size=50))
def test_visible_text_is_never_lost(text: str) -> None:
    visible = normalised(text)

    escaped = renderers.escape_markdown(text)

    assert bool(escaped) == bool(visible)
    assert unescape(escaped) == visible


# ---------------------------------------------------------------- size


def test_a_depth_256_tree_renders_with_indentation_per_level() -> None:
    markdown = renderers.to_markdown(source(chain(256)))

    lines = markdown.splitlines()[2:]
    assert len(lines) == 256
    assert lines[-1] == "  " * 255 + "- level 255"


def test_trees_deeper_than_the_recursion_limit_render() -> None:
    depth = sys.getrecursionlimit() + 500

    markdown = renderers.to_markdown(source(chain(depth)))
    document = renderers.to_json(source(chain(depth)), exported_at=EXPORTED_AT)

    assert len(markdown.splitlines()) == depth + 2
    assert len(document["nodes"]) == depth


def test_a_10000_node_tree_renders() -> None:
    nodes = [node(0, None, "V", "root")]
    nodes += [node(i, 0, f"V{i:05d}", f"child {i}") for i in range(1, 100)]
    nodes += [node(i, 1 + i % 99, f"V{i:05d}", f"leaf {i}") for i in range(100, 10_000)]
    links = [link(i, i, i + 1) for i in range(100, 200)]

    markdown = renderers.to_markdown(source(nodes, links))
    document = renderers.to_json(source(nodes, links), exported_at=EXPORTED_AT)

    assert len(markdown.splitlines()) == 10_002
    assert markdown.count("→") == 100
    assert len(document["nodes"]) == 10_000


# ---------------------------------------------------------------- file names


@pytest.mark.parametrize(
    ("title", "expected"),
    [
        ("Launch plan", "launch-plan.md"),
        ('../../etc/passwd"; rm -rf', "etcpasswd-rm-rf.md"),
        ("Ünïcödé Plän", "unicode-plan.md"),
        ("中文", "map.md"),
        ("---", "map.md"),
        ("a" * 300, "a" * 80 + ".md"),
    ],
)
def test_file_names_are_safe_ascii(title: str, expected: str) -> None:
    assert renderers.filename(title, "md") == expected
