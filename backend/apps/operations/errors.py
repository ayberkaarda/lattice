"""Domain errors of the operation engine (reasons from specification 4.6).

Errors shared with the map API (``MapArchived``, ``NodeDeleted``,
``InvalidAnchor``, ``LimitExceeded``) live in ``apps.maps``.
"""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, Any

from apps.maps.locking import ResourceBusy
from common.exceptions import (
    DomainConflict,
    DomainError,
    DomainNotFound,
    DomainValidationError,
    Reason,
)

if TYPE_CHECKING:
    from collections.abc import Mapping

    from apps.operations.schemas import UndoConflictReason


class ParentDeleted(DomainConflict):
    """The parent (or a link endpoint) the operation needs is deleted."""

    default_reason = Reason.PARENT_DELETED
    default_detail = "The parent node is deleted."


class Cycle(DomainValidationError):
    """A move would put a node under itself or one of its descendants."""

    default_reason = Reason.CYCLE
    default_detail = "A node cannot move into its own subtree."


class RootImmutable(DomainValidationError):
    """The root cannot be deleted, moved or reparented."""

    default_reason = Reason.ROOT_IMMUTABLE
    default_detail = "The root node cannot be deleted or moved."


class SubtreeChanged(DomainConflict):
    """A node or link of the subtree changed after the version the client saw."""

    default_reason = Reason.SUBTREE_CHANGED
    default_detail = "The subtree changed after base_seq."


class VersionConflict(DomainConflict):
    """``prev_version`` does not match; ``current`` holds the server state."""

    default_reason = Reason.VERSION_CONFLICT
    default_detail = "The version does not match the current version."

    def __init__(self, current: Mapping[str, Any]) -> None:
        super().__init__(extra={"current": dict(current)})


class IdempotencyMismatch(DomainConflict):
    """The submission identity was already used for a different payload."""

    default_reason = Reason.IDEMPOTENCY_MISMATCH
    default_detail = "client_id and client_seq were already used for a different request."


class UndoConflict(DomainConflict):
    """Undo or redo cannot apply; ``detail`` carries the sub-reason (specification 4.6).

    ``extra`` keeps members of the underlying error (for example ``limit`` and
    ``maximum`` of ``LIMIT_EXCEEDED``).
    """

    default_reason = Reason.UNDO_CONFLICT

    def __init__(
        self, sub_reason: UndoConflictReason, *, extra: Mapping[str, Any] | None = None
    ) -> None:
        self.sub_reason = sub_reason
        super().__init__(sub_reason.value, extra=extra)


class NothingToUndo(DomainNotFound):
    """There is no undo (or redo) target for the actor in this map."""

    default_reason = Reason.NOTHING_TO_UNDO
    default_detail = "There is nothing to undo or redo."


class StaleMap(DomainError):
    """The client is too far behind for catch-up and must reload the snapshot."""

    status_code = HTTPStatus.GONE
    default_reason = Reason.STALE_MAP
    default_detail = "Too many operations behind; reload the snapshot."


#: A lock or statement did not finish within the operation timeouts, or the
#: database aborted a deadlock or serialization race (503, retry). One class
#: for every map writer: ``apps.maps.locking.ResourceBusy``.
MapBusy = ResourceBusy


class StaleTarget(DomainConflict):
    """A row the inverse must revive is no longer in the state the target left.

    Raised only while applying a stored inverse; undo and redo report it as
    ``UNDO_CONFLICT`` / ``FIELD_CHANGED``.
    """

    default_reason = Reason.UNDO_CONFLICT
    default_detail = "FIELD_CHANGED"
