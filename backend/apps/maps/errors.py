"""Domain errors of maps, shared with ``apps.operations``."""

from __future__ import annotations

from common.exceptions import DomainConflict, DomainValidationError, Reason


class MapArchived(DomainConflict):
    """The map is archived and rejects changes."""

    default_reason = Reason.MAP_ARCHIVED
    default_detail = "The map is archived."


class NodeDeleted(DomainConflict):
    """The node is deleted."""

    default_reason = Reason.NODE_DELETED
    default_detail = "The node is deleted."


class InvalidAnchor(DomainValidationError):
    """``after_id`` is not a live sibling under the destination parent."""

    default_reason = Reason.INVALID_ANCHOR
    default_detail = "The anchor is not a live sibling under the destination parent."
