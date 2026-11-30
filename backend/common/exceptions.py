"""Domain exceptions and their mapping to RFC 9457 Problem Details.

Services raise the ``Domain*`` classes below; they never raise DRF or Django
HTTP exceptions. The DRF exception handler :func:`problem_exception_handler`
turns both domain errors and framework errors into one response shape::

    {
      "type": "urn:lattice:problem:invalid-payload",
      "title": "Unprocessable Content",
      "status": 422,
      "detail": "The request body is invalid.",
      "reason": "INVALID_PAYLOAD",
      "instance": "/api/v1/auth/register/",
      "errors": {"email": ["Enter a valid email address."]}
    }

``reason`` is the machine-readable code shared with the realtime protocol.
"""

from __future__ import annotations

from enum import StrEnum
from http import HTTPStatus
from typing import TYPE_CHECKING, Any, ClassVar

import structlog
from django.core.exceptions import PermissionDenied as DjangoPermissionDenied
from django.http import Http404
from psycopg_pool import PoolTimeout
from rest_framework import exceptions as drf
from rest_framework.response import Response

if TYPE_CHECKING:
    from collections.abc import Mapping

PROBLEM_CONTENT_TYPE = "application/problem+json"
PROBLEM_TYPE_PREFIX = "urn:lattice:problem:"

logger = structlog.get_logger("lattice.errors")


class Reason(StrEnum):
    """Machine-readable error reasons shared by REST and the realtime protocol."""

    # Shared with the realtime protocol (specification 4.6).
    VERSION_CONFLICT = "VERSION_CONFLICT"
    SUBTREE_CHANGED = "SUBTREE_CHANGED"
    UNDO_CONFLICT = "UNDO_CONFLICT"
    IDEMPOTENCY_MISMATCH = "IDEMPOTENCY_MISMATCH"
    LAST_OWNER = "LAST_OWNER"
    ALREADY_MEMBER = "ALREADY_MEMBER"
    INACTIVE_USER = "INACTIVE_USER"
    NOT_FOUND = "NOT_FOUND"
    NOTHING_TO_UNDO = "NOTHING_TO_UNDO"
    NODE_DELETED = "NODE_DELETED"
    PARENT_DELETED = "PARENT_DELETED"
    CYCLE = "CYCLE"
    INVALID_ANCHOR = "INVALID_ANCHOR"
    ROOT_IMMUTABLE = "ROOT_IMMUTABLE"
    INVALID_PAYLOAD = "INVALID_PAYLOAD"
    LIMIT_EXCEEDED = "LIMIT_EXCEEDED"
    FORBIDDEN = "FORBIDDEN"
    MAP_ARCHIVED = "MAP_ARCHIVED"
    RATE_LIMITED = "RATE_LIMITED"
    STALE_MAP = "STALE_MAP"
    # REST and authentication only.
    MALFORMED_REQUEST = "MALFORMED_REQUEST"
    NOT_AUTHENTICATED = "NOT_AUTHENTICATED"
    AUTHENTICATION_FAILED = "AUTHENTICATION_FAILED"
    INVALID_CREDENTIALS = "INVALID_CREDENTIALS"
    INVALID_TOKEN = "INVALID_TOKEN"  # noqa: S105 - a reason code
    CSRF_FAILED = "CSRF_FAILED"
    EMAIL_NOT_VERIFIED = "EMAIL_NOT_VERIFIED"
    METHOD_NOT_ALLOWED = "METHOD_NOT_ALLOWED"
    NOT_ACCEPTABLE = "NOT_ACCEPTABLE"
    UNSUPPORTED_MEDIA_TYPE = "UNSUPPORTED_MEDIA_TYPE"
    INTERNAL_ERROR = "INTERNAL_ERROR"
    SERVICE_UNAVAILABLE = "SERVICE_UNAVAILABLE"


class DomainError(Exception):
    """Base class of every error a service raises on purpose.

    Subclasses fix the HTTP status; each raise may refine the ``reason``,
    attach per-field ``errors`` and add ``extra`` Problem Details members
    (for example the current state of a conflicting resource).
    """

    status_code: ClassVar[int] = HTTPStatus.BAD_REQUEST
    default_reason: ClassVar[Reason] = Reason.INVALID_PAYLOAD
    default_detail: ClassVar[str] = "The request could not be processed."

    def __init__(
        self,
        detail: str | None = None,
        *,
        reason: Reason | None = None,
        errors: Mapping[str, list[str]] | None = None,
        extra: Mapping[str, Any] | None = None,
    ) -> None:
        self.detail = detail or self.default_detail
        self.reason = reason or self.default_reason
        self.errors = dict(errors) if errors else None
        self.extra = dict(extra) if extra else {}
        super().__init__(self.detail)


class DomainValidationError(DomainError):
    """The input is well-formed but violates a rule (HTTP 422)."""

    status_code = HTTPStatus.UNPROCESSABLE_CONTENT
    default_reason = Reason.INVALID_PAYLOAD
    default_detail = "The request is invalid."


class DomainConflict(DomainError):
    """The request conflicts with the current state (HTTP 409)."""

    status_code = HTTPStatus.CONFLICT
    default_reason = Reason.VERSION_CONFLICT
    default_detail = "The request conflicts with the current state."


class DomainPermissionDenied(DomainError):
    """The caller may not perform the action (HTTP 403)."""

    status_code = HTTPStatus.FORBIDDEN
    default_reason = Reason.FORBIDDEN
    default_detail = "You do not have permission to perform this action."


class DomainNotFound(DomainError):
    """The resource does not exist or is not visible to the caller (HTTP 404)."""

    status_code = HTTPStatus.NOT_FOUND
    default_reason = Reason.NOT_FOUND
    default_detail = "Not found."


class DomainAuthenticationFailed(DomainError):
    """Credentials or a session token were rejected (HTTP 401)."""

    status_code = HTTPStatus.UNAUTHORIZED
    default_reason = Reason.AUTHENTICATION_FAILED
    default_detail = "Authentication failed."


class DomainServiceUnavailable(DomainError):
    """A dependency the request needs (Redis, ...) is unavailable (HTTP 503)."""

    status_code = HTTPStatus.SERVICE_UNAVAILABLE
    default_reason = Reason.SERVICE_UNAVAILABLE
    default_detail = "The service is temporarily unavailable. Try again later."


_DRF_REASONS: tuple[tuple[type[drf.APIException], Reason], ...] = (
    (drf.ValidationError, Reason.INVALID_PAYLOAD),
    (drf.ParseError, Reason.MALFORMED_REQUEST),
    (drf.NotAuthenticated, Reason.NOT_AUTHENTICATED),
    (drf.AuthenticationFailed, Reason.AUTHENTICATION_FAILED),
    (drf.PermissionDenied, Reason.FORBIDDEN),
    (drf.NotFound, Reason.NOT_FOUND),
    (drf.MethodNotAllowed, Reason.METHOD_NOT_ALLOWED),
    (drf.NotAcceptable, Reason.NOT_ACCEPTABLE),
    (drf.UnsupportedMediaType, Reason.UNSUPPORTED_MEDIA_TYPE),
    (drf.Throttled, Reason.RATE_LIMITED),
)

_GENERIC_DETAILS: dict[Reason, str] = {
    Reason.INVALID_PAYLOAD: "The request is invalid.",
    Reason.AUTHENTICATION_FAILED: "The access token is invalid or expired.",
    Reason.RATE_LIMITED: "Too many requests. Try again later.",
}


def flatten_errors(detail: Any, prefix: str = "") -> dict[str, list[str]]:  # noqa: ANN401
    """Turn a nested DRF error structure into ``{"field.path": [messages]}``."""
    if isinstance(detail, dict):
        flat: dict[str, list[str]] = {}
        for key, value in detail.items():
            flat.update(flatten_errors(value, f"{prefix}.{key}" if prefix else str(key)))
        return flat
    if isinstance(detail, list):
        if all(not isinstance(item, (dict, list)) for item in detail):
            return {prefix or "non_field_errors": [str(item) for item in detail]}
        flat = {}
        for index, item in enumerate(detail):
            flat.update(flatten_errors(item, f"{prefix}.{index}" if prefix else str(index)))
        return flat
    return {prefix or "non_field_errors": [str(detail)]}


def problem_body(  # noqa: PLR0913 - one keyword per Problem Details member
    *,
    status: int,
    reason: Reason,
    detail: str,
    instance: str | None = None,
    errors: Mapping[str, list[str]] | None = None,
    extra: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a Problem Details document."""
    body: dict[str, Any] = {**(extra or {})}
    body.update(
        {
            "type": PROBLEM_TYPE_PREFIX + reason.value.lower().replace("_", "-"),
            "title": HTTPStatus(status).phrase,
            "status": status,
            "detail": detail,
            "reason": reason.value,
        }
    )
    if instance is not None:
        body["instance"] = instance
    if errors:
        body["errors"] = dict(errors)
    return body


def problem_response(exc: DomainError, *, instance: str | None = None) -> Response:
    """Render a domain error as a Problem Details response."""
    return Response(
        problem_body(
            status=exc.status_code,
            reason=exc.reason,
            detail=exc.detail,
            instance=instance,
            errors=exc.errors,
            extra=exc.extra,
        ),
        status=exc.status_code,
        content_type=PROBLEM_CONTENT_TYPE,
    )


def _from_api_exception(exc: drf.APIException) -> tuple[Reason, str, dict[str, list[str]] | None]:
    reason = next(
        (mapped for cls, mapped in _DRF_REASONS if isinstance(exc, cls)),
        Reason.INVALID_PAYLOAD,
    )
    if reason is Reason.NOT_AUTHENTICATED and exc.status_code == HTTPStatus.FORBIDDEN:
        # DRF downgrades 401 to 403 when no authenticator can challenge.
        reason = Reason.FORBIDDEN
    if isinstance(exc, drf.ValidationError):
        return reason, _GENERIC_DETAILS[reason], flatten_errors(exc.detail)
    if isinstance(exc.detail, str):
        detail = str(exc.detail)
    else:
        detail = _GENERIC_DETAILS.get(reason, HTTPStatus(exc.status_code).phrase)
    return reason, detail, None


def is_pool_exhausted(exc: BaseException) -> bool:
    """Whether ``exc`` is a connection pool timeout, raw or wrapped by Django."""
    return isinstance(exc, PoolTimeout) or isinstance(exc.__cause__, PoolTimeout)


def problem_exception_handler(exc: Exception, context: Mapping[str, Any]) -> Response:
    """DRF ``EXCEPTION_HANDLER``: render every error as Problem Details.

    An exhausted connection pool (the first query of a request, for example in
    authentication, waited ``LATTICE_DB_POOL_TIMEOUT`` for a connection) is a
    503 ``SERVICE_UNAVAILABLE``, like a busy lock inside a bounded transaction.
    """
    # Imported here: the authentication classes import this module while
    # rest_framework.views is still initialising.
    from rest_framework.views import set_rollback  # noqa: PLC0415

    request = context.get("request")
    instance = request.path if request is not None else None
    headers: dict[str, str] = {}

    if not isinstance(exc, DomainError) and is_pool_exhausted(exc):
        logger.warning("db_pool_exhausted", error=type(exc).__name__)
        exc = DomainServiceUnavailable()

    if isinstance(exc, DomainError):
        response = problem_response(exc, instance=instance)
        set_rollback()
        return response

    if isinstance(exc, Http404):
        exc = drf.NotFound()
    elif isinstance(exc, DjangoPermissionDenied):
        exc = drf.PermissionDenied()

    if isinstance(exc, drf.APIException):
        # Schema violations are 422 INVALID_PAYLOAD, as on the realtime path;
        # 400 is kept for bodies that cannot be parsed at all.
        is_invalid = isinstance(exc, drf.ValidationError)
        status = HTTPStatus.UNPROCESSABLE_CONTENT if is_invalid else exc.status_code
        reason, detail, errors = _from_api_exception(exc)
        if auth_header := getattr(exc, "auth_header", None):
            headers["WWW-Authenticate"] = auth_header
        wait: float | None = getattr(exc, "wait", None)
        if isinstance(exc, drf.Throttled) and wait is not None:
            headers["Retry-After"] = str(max(1, round(wait)))
    else:
        # Called from DRF's except block, so the traceback is still available.
        logger.error("unhandled_exception", error=type(exc).__name__, exc_info=exc)
        status = HTTPStatus.INTERNAL_SERVER_ERROR
        reason, detail, errors = Reason.INTERNAL_ERROR, "An unexpected error occurred.", None

    set_rollback()
    return Response(
        problem_body(status=status, reason=reason, detail=detail, instance=instance, errors=errors),
        status=status,
        headers=headers,
        content_type=PROBLEM_CONTENT_TYPE,
    )
