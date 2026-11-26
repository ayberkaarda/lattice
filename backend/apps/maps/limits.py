"""Domain limits (specification 2.3) and the error that reports them.

Values come from ``config.env`` (``LATTICE_MAX_*``) through the
``LATTICE_LIMITS`` setting and are read on every call, so tests can override
them with ``settings``. REST and realtime paths use the same values.
"""

from __future__ import annotations

from dataclasses import dataclass

from django.conf import settings

from common.exceptions import DomainConflict, Reason

# Names reported in LIMIT_EXCEEDED problems (``limit`` member).
MAX_NODES_PER_MAP = "MAX_NODES_PER_MAP"
MAX_TREE_DEPTH = "MAX_TREE_DEPTH"
MAX_LINKS_PER_MAP = "MAX_LINKS_PER_MAP"
MAX_MAPS_PER_WORKSPACE = "MAX_MAPS_PER_WORKSPACE"
MAX_NODE_TEXT_LENGTH = "MAX_NODE_TEXT_LENGTH"
MAX_LINK_LABEL_LENGTH = "MAX_LINK_LABEL_LENGTH"
MAX_STYLE_BYTES = "MAX_STYLE_BYTES"
MAX_SETTINGS_BYTES = "MAX_SETTINGS_BYTES"


@dataclass(frozen=True, slots=True)
class Limits:
    """The configured limits."""

    max_nodes_per_map: int
    # Levels of a tree including the root: a node's depth (root = 0) stays below this.
    max_tree_depth: int
    max_links_per_map: int
    max_maps_per_workspace: int
    max_node_text_length: int
    max_link_label_length: int
    max_style_bytes: int
    max_settings_bytes: int


def current() -> Limits:
    """Return the limits in effect."""
    values: dict[str, int] = settings.LATTICE_LIMITS
    return Limits(**{name.lower(): int(value) for name, value in values.items()})


class LimitExceeded(DomainConflict):
    """A configured limit would be exceeded."""

    default_reason = Reason.LIMIT_EXCEEDED
    default_detail = "A limit would be exceeded."

    def __init__(self, limit: str, maximum: int) -> None:
        super().__init__(
            f"The limit {limit} ({maximum}) would be exceeded.",
            extra={"limit": limit, "maximum": maximum},
        )
