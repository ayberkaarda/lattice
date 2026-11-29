r"""Request body parsers.

:class:`BoundedJSONParser` is DRF's JSON parser with two extra refusals,
both answered as a malformed request (400 ``MALFORMED_REQUEST``):

* nesting deeper than :data:`MAX_JSON_DEPTH`. Without the cap, a body of a
  few kilobytes of ``[[[[...]]]]`` makes ``json.load`` raise
  ``RecursionError`` (a 500), and documents just under the interpreter's
  limit can still exhaust the stack in later validation. Every API payload
  is a few levels deep (operation bodies, styles, settings, preferences).
* a string or key holding an unpaired UTF-16 surrogate (a lone ``\ud800``-style escape):
  JSON escapes allow it, but it is not text. It cannot be encoded as UTF-8,
  so it would fail in PostgreSQL, in logs or on the way back to a client.
  Escaped surrogate *pairs* decode to one ordinary character and are fine.

:func:`json_defect` is shared with the WebSocket consumer, which parses its
frames itself and applies the depth cap only.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from rest_framework.exceptions import ParseError
from rest_framework.parsers import JSONParser

if TYPE_CHECKING:
    from collections.abc import Mapping
    from typing import IO

# Containers, counting the document itself: {"a": [1]} is 2 deep.
MAX_JSON_DEPTH = 32
TOO_DEEP = f"JSON parse error - nested deeper than {MAX_JSON_DEPTH} levels."
UNPAIRED_SURROGATE = "JSON parse error - a string holds an unpaired UTF-16 surrogate."


class BoundedJSONParser(JSONParser):
    """``application/json`` bodies that are shallow enough and hold only real text."""

    def parse(
        self,
        stream: IO[Any],
        media_type: str | None = None,
        parser_context: Mapping[str, Any] | None = None,
    ) -> Any:  # noqa: ANN401 - any JSON value
        """Parse the body and refuse documents that are too deep or not text."""
        try:
            data = super().parse(stream, media_type, parser_context)
        except RecursionError:
            raise ParseError(TOO_DEEP) from None
        defect = json_defect(data)
        if defect is not None:
            raise ParseError(defect)
        return data


def json_defect(value: object, max_depth: int = MAX_JSON_DEPTH, *, text: bool = True) -> str | None:
    """Return why a parsed JSON value is refused, or ``None`` (an iterative walk).

    ``text=False`` checks the depth only (the WebSocket consumer leaves text
    checks to each message type's own validation).
    """
    pending: list[tuple[object, int]] = [(value, 1)]
    while pending:
        item, depth = pending.pop()
        if isinstance(item, str):
            if text and not is_text(item):
                return UNPAIRED_SURROGATE
            continue
        if isinstance(item, dict):
            if text and not all(is_text(key) for key in item):
                return UNPAIRED_SURROGATE
            children: list[object] = list(item.values())
        elif isinstance(item, list):
            children = item
        else:
            continue
        if depth > max_depth:
            return TOO_DEEP
        pending.extend((child, depth + 1) for child in children)
    return None


def is_text(value: str) -> bool:
    """Return whether ``value`` can be encoded as UTF-8 (no lone surrogates)."""
    if value.isascii():
        return True
    try:
        value.encode()
    except UnicodeEncodeError:
        return False
    return True
