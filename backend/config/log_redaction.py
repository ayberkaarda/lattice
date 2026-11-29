"""Keep query strings out of every rendered log record.

uvicorn writes the full request target, query string included, into its
access log and into the "WebSocket ... [accepted]/403/<status>" handshake
lines of its error log. Realtime tickets travel in the query string of the
WebSocket URL (``ws/maps/{id}/?ticket=...``), so query strings must never be
rendered.

The redaction works on the structured parts of a record before it is
formatted, so no delimiter inside a query (quotes, encoded characters, more
parameters) can end it early:

* a positional or named argument that is a request target (``/path?...`` or
  ``scheme://host/path?...``) loses everything from its first ``?``; uvicorn
  quotes the path, so the first literal ``?`` is the query separator;
* free text (preformatted messages, exception tracebacks, structlog fields)
  loses everything after a path's ``?`` up to the next whitespace, which an
  HTTP request target cannot contain; any ``ticket=`` parameter is redacted
  wherever it appears. The scan is linear (one split at whitespace, ``find``
  per token), so long attacker-chosen targets cannot make logging slow;
* structlog event fields named like a query (``query_string``, ``query``,
  ``ticket``) are replaced as a whole, and nested containers are walked.

The filter is attached to every handler of the logging configuration (so
records propagated from any logger are covered) and to the uvicorn loggers;
a record is redacted once, however many of them it passes.
The edge (nginx) logs ``$uri`` only and silences request-bearing error
records of its proxied locations (deploy/nginx/snippets/proxy.conf).
"""

from __future__ import annotations

import logging
import re
import traceback
from typing import Any, Final

__all__ = [
    "REDACTED",
    "QueryStringRedactionFilter",
    "redact",
    "redact_event",
    "redact_query_strings",
    "redact_target",
]

REDACTED: Final = "?[redacted]"
_REDACTED_VALUE: Final = "[redacted]"
#: Whitespace, kept as separate tokens when free text is split.
_WHITESPACE: Final = re.compile(r"(\s+)")
#: A ticket parameter anywhere, also without a preceding path.
_TICKET: Final = re.compile(r"(?i)(\bticket=)[^\s&]*")
#: A request target: origin form or absolute form.
_TARGET: Final = re.compile(r"^(?:/|[A-Za-z][A-Za-z0-9+.-]*://)\S*\?")
#: Event fields whose whole value is a query string or a credential.
_QUERY_FIELDS: Final = frozenset({"query_string", "query", "querystring", "ticket", "qs"})
_FILTER_NAME: Final = "redact_query_strings"
#: Set on a record once it is redacted, so further filters skip it.
_MARK: Final = "_query_strings_redacted"
#: Event fields that the structured formatter renders after the filter ran.
_RENDERED_FIELDS: Final = ("exception", "stack")
#: Loggers whose records carry request targets.
REDACTED_LOGGERS: Final = ("uvicorn.access", "uvicorn.error")


def _redact_token(token: str) -> str:
    """Cut a whitespace-free token at the first ``?`` that follows a ``/``."""
    slash = token.find("/")
    if slash < 0:
        return token
    mark = token.find("?", slash)
    if mark < 0:
        return token
    return token[:mark] + REDACTED


def redact(text: str) -> str:
    """Replace the query string of every path, and every ticket parameter, in ``text``.

    Linear in the length of ``text``: it is split once at whitespace (which a
    request target cannot contain) and every token is scanned with ``find``.
    """
    if "?" in text and "/" in text:
        text = "".join(_redact_token(token) for token in _WHITESPACE.split(text))
    if "=" in text:
        text = _TICKET.sub(lambda match: match.group(1) + _REDACTED_VALUE, text)
    return text


def redact_target(value: str) -> str:
    """Drop everything from the first ``?`` of a request target; redact other text."""
    if "?" in value and _TARGET.match(value):
        return value.split("?", 1)[0] + REDACTED
    return redact(value)


def _redact_argument(value: object) -> object:
    if isinstance(value, str):
        return redact_target(value)
    if isinstance(value, bytes | bytearray):
        return redact_target(bytes(value).decode("latin-1"))
    return value


def _redact_field(key: object, value: object) -> object:
    if isinstance(key, str) and key.lower() in _QUERY_FIELDS and value not in (None, "", b""):
        return REDACTED
    return _redact_structure(value)


def _redact_structure(value: object) -> object:
    if isinstance(value, dict):
        return {key: _redact_field(key, item) for key, item in value.items()}
    if isinstance(value, list | tuple):
        return type(value)(_redact_structure(item) for item in value)
    return _redact_argument(value)


class QueryStringRedactionFilter(logging.Filter):
    """Rewrite a record's message, arguments and traceback without query strings."""

    def filter(self, record: logging.LogRecord) -> bool:
        """Redact in place, once per record; never drop the record."""
        if getattr(record, _MARK, False):
            return True
        setattr(record, _MARK, True)
        if isinstance(record.msg, str):
            record.msg = redact(record.msg)
        elif isinstance(record.msg, dict):
            # A structlog event dict; copied, so the caller's dict is untouched.
            record.msg = _redact_structure(record.msg)
        if isinstance(record.args, tuple):
            record.args = tuple(_redact_structure(value) for value in record.args)
        elif isinstance(record.args, dict):
            record.args = _redact_structure(record.args)  # type: ignore[assignment]
        self._redact_exception(record)
        return True

    @staticmethod
    def _redact_exception(record: logging.LogRecord) -> None:
        """Cache a redacted traceback in ``exc_text``; keep ``exc_info`` for other readers.

        Plain ``logging.Formatter`` subclasses render ``exc_text`` when it is
        set. The structured formatter renders ``exc_info`` itself, so its
        output is redacted by :func:`redact_event` instead.
        """
        if record.exc_info and record.exc_info[0] is not None:
            text = "".join(traceback.format_exception(*record.exc_info)).rstrip("\n")
            record.exc_text = redact(text)
        elif record.exc_text:
            record.exc_text = redact(record.exc_text)


def redact_event(_: object, __: str, event_dict: dict[str, Any]) -> dict[str, Any]:
    """Structlog processor: redact the tracebacks the formatter rendered itself.

    Runs first in the structured formatter's processors, after the foreign
    pre-chain has rendered ``exception``/``stack`` from the record. Everything
    else was already redacted by the handler filter: structlog's own events
    (their ``exception`` included) and the message of foreign records.
    """
    if event_dict.get("_from_structlog", True):
        return event_dict
    for key in _RENDERED_FIELDS:
        value = event_dict.get(key)
        if isinstance(value, str):
            event_dict[key] = redact(value)
    return event_dict


def redact_query_strings(config: dict[str, Any]) -> dict[str, Any]:
    """Attach the redaction filter to every handler and the uvicorn loggers.

    Structured (structlog) formatters also get :func:`redact_event` as their
    first processor, so tracebacks they render are redacted too.
    """
    filters = config.setdefault("filters", {})
    filters[_FILTER_NAME] = {"()": f"{__name__}.QueryStringRedactionFilter"}
    for handler in config.get("handlers", {}).values():
        handler["filters"] = [*handler.get("filters", []), _FILTER_NAME]
    for formatter in config.get("formatters", {}).values():
        processors = formatter.get("processors")
        if isinstance(processors, list) and redact_event not in processors:
            # First, while the record's origin (``_from_structlog``) is still known.
            processors.insert(0, redact_event)
    loggers = config.setdefault("loggers", {})
    for name in REDACTED_LOGGERS:
        logger = loggers.setdefault(name, {})
        logger["filters"] = [*logger.get("filters", []), _FILTER_NAME]
    return config
