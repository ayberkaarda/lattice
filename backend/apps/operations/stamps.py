"""Last-writer stamp keys and the undo/redo stamp comparison (specification 4.5).

Every shared field an operation writes is named by a stamp key:

* ``n:<node id>:text`` -> ``Node.text_seq``
* ``n:<node id>:struct`` -> ``Node.struct_seq`` (parent and position)
* ``n:<node id>:style:<key>`` -> ``Node.style_seqs[key]``
* ``l:<link id>:label`` -> ``Link.label_seq``
* ``m:settings:<key>`` -> ``Map.settings_seqs[key]``

A missing per-key entry reads as ``0`` (never written). The applier records,
per key, the stamp before and after an operation in ``Operation.preimage``;
undo and redo compare the current stamps with the target's ``after`` and
reinstate its ``before``.
"""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING

from apps.maps.models import Link, Map, Node

if TYPE_CHECKING:
    from collections.abc import Mapping

NODE = "n"
LINK = "l"
MAP = "m"


def node_text(node_id: uuid.UUID) -> str:
    """Key of a node's text."""
    return f"{NODE}:{node_id}:text"


def node_struct(node_id: uuid.UUID) -> str:
    """Key of a node's parent and position."""
    return f"{NODE}:{node_id}:struct"


def node_style(node_id: uuid.UUID, key: str) -> str:
    """Key of one style member of a node."""
    return f"{NODE}:{node_id}:style:{key}"


def link_label(link_id: uuid.UUID) -> str:
    """Key of a link's label."""
    return f"{LINK}:{link_id}:label"


def setting(key: str) -> str:
    """Key of one map settings member."""
    return f"{MAP}:settings:{key}"


def _node_stamp(row: tuple[int, int, dict[str, int]], parts: list[str]) -> int:
    text_seq, struct_seq, style_seqs = row
    if parts[2] == "text":
        return text_seq
    if parts[2] == "struct":
        return struct_seq
    return int(style_seqs.get(parts[3], 0))


def current(map_row: Map, keys: Mapping[str, int] | list[str]) -> dict[str, int]:
    """Read the current stamp of every key (two queries at most).

    ``map_row`` must be the locked map row; settings stamps come from it. A
    key of a row that does not exist in this map reads as ``-1``, which never
    equals a recorded stamp.
    """
    split = {key: key.split(":", 3) for key in keys}
    node_ids = {uuid.UUID(parts[1]) for parts in split.values() if parts[0] == NODE}
    link_ids = {uuid.UUID(parts[1]) for parts in split.values() if parts[0] == LINK}
    nodes: dict[uuid.UUID, tuple[int, int, dict[str, int]]] = {}
    if node_ids:
        nodes = {
            row[0]: (row[1], row[2], row[3])
            for row in Node.objects.filter(map_id=map_row.pk, pk__in=node_ids).values_list(
                "id", "text_seq", "struct_seq", "style_seqs"
            )
        }
    links: dict[uuid.UUID, int] = {}
    if link_ids:
        links = dict(
            Link.objects.filter(map_id=map_row.pk, pk__in=link_ids).values_list("id", "label_seq")
        )
    found: dict[str, int] = {}
    for key, parts in split.items():
        if parts[0] == MAP:
            found[key] = int(map_row.settings_seqs.get(parts[2], 0))
        elif parts[0] == NODE:
            row = nodes.get(uuid.UUID(parts[1]))
            found[key] = -1 if row is None else _node_stamp(row, parts)
        else:
            found[key] = links.get(uuid.UUID(parts[1]), -1)
    return found


def unchanged(map_row: Map, expected: Mapping[str, int]) -> bool:
    """Return whether every key still holds the stamp in ``expected``."""
    return current(map_row, expected) == dict(expected)
