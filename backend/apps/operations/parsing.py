"""Parse client documents with the contract models (REST bodies and realtime frames).

Schema violations become ``INVALID_PAYLOAD`` with per-field messages. Text
and labels above the contract ceiling (``NODE_TEXT_MAX_LENGTH``,
``LINK_LABEL_MAX_LENGTH``) are reported as ``LIMIT_EXCEEDED``, like input
above a lower configured limit: configured limits may only lower the
ceilings, so a too-long value exceeds both (specification 2.3).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Final

from pydantic import TypeAdapter, ValidationError

from apps.maps import limits
from apps.operations.schemas import SUBMISSION_ADAPTER, OperationSubmission, UndoRedoRequest
from common.exceptions import DomainValidationError

if TYPE_CHECKING:
    from pydantic_core import ErrorDetails

__all__ = ["UNDO_REDO_ADAPTER", "parse_submission", "parse_undo_redo"]

UNDO_REDO_ADAPTER: Final[TypeAdapter[UndoRedoRequest]] = TypeAdapter(UndoRedoRequest)
_TAG_ERRORS: Final = frozenset({"union_tag_invalid", "union_tag_not_found"})
UNKNOWN_KIND: Final = "Unknown operation kind."
#: Last path member of a too-long string -> the limit it exceeds.
_LENGTH_LIMITS: Final = {"text": limits.MAX_NODE_TEXT_LENGTH, "label": limits.MAX_LINK_LABEL_LENGTH}


def _limit_of(errors: list[ErrorDetails]) -> str | None:
    """Return the exceeded limit when every error is a too-long text or label."""
    found = {
        _LENGTH_LIMITS.get(str(item["loc"][-1])) if item["loc"] else None
        for item in errors
        if item["type"] == "string_too_long"
    }
    if (
        len(found) == 1
        and None not in found
        and all(e["type"] == "string_too_long" for e in errors)
    ):
        return found.pop()
    return None


def _maximum(limit: str) -> int:
    current = limits.current()
    if limit == limits.MAX_NODE_TEXT_LENGTH:
        return current.max_node_text_length
    return current.max_link_label_length


def _parse[T](adapter: TypeAdapter[T], data: object) -> T:
    try:
        return adapter.validate_python(data)
    except ValidationError as error:
        details = error.errors(include_url=False, include_input=False)
        limit = _limit_of(details)
        if limit is not None:
            raise limits.LimitExceeded(limit, _maximum(limit)) from None
        kind = data.get("kind") if isinstance(data, dict) else None
        errors: dict[str, list[str]] = {}
        for item in details:
            loc = list(item["loc"])
            if loc and loc[0] == kind:
                # Tagged unions prefix the path with the tag; the client sent no such member.
                loc = loc[1:]
            message = item["msg"]
            if item["type"] in _TAG_ERRORS:
                # Pydantic quotes the submitted tag; answers never echo submitted values.
                loc = ["kind"]
                message = UNKNOWN_KIND
            path = ".".join(str(part) for part in loc) or "non_field_errors"
            errors.setdefault(path, []).append(message)
        raise DomainValidationError(errors=errors) from None


def parse_submission(data: object) -> OperationSubmission:
    """Validate an operation submission (``{client_id, client_seq, kind, payload}``)."""
    return _parse(SUBMISSION_ADAPTER, data)


def parse_undo_redo(data: object) -> UndoRedoRequest:
    """Validate an undo or redo request body."""
    return _parse(UNDO_REDO_ADAPTER, data)
