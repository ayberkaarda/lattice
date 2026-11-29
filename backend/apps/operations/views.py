"""Operation log, submission, undo and redo endpoints under ``/api/v1/`` (thin).

The map is resolved through the caller's membership first (non-members get
404, roles that may not act get 403), and only then is the body or query
validated; the service repeats the role check under the map lock. Bodies
are parsed with the contract models (``apps.operations.schemas``), so REST
and the realtime path accept exactly the same documents.
"""

from __future__ import annotations

import re
from http import HTTPStatus
from typing import TYPE_CHECKING, Any, Final

from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework.response import Response
from rest_framework.utils.urls import replace_query_param
from rest_framework.views import APIView

from apps.accounts.authentication import request_session_id, request_user
from apps.maps import selectors as map_selectors
from apps.operations import parsing, selectors, serializers, services
from apps.operations.errors import StaleMap
from apps.operations.schemas import MAX_SAFE_INTEGER, UndoRedoRequest
from apps.operations.throttles import OperationThrottle
from apps.workspaces.permissions import Action, require
from apps.workspaces.views import PrivateMixin
from common.exceptions import DomainValidationError
from common.openapi import problems
from common.pagination import MAX_PAGE_SIZE

if TYPE_CHECKING:
    from rest_framework.request import Request
    from rest_framework.throttling import BaseThrottle

    from apps.maps.models import Map
    from apps.operations.services import OperationResult

TAGS: Final = ["operations"]
_DIGITS: Final = re.compile(r"^[0-9]{1,16}$")

MAP_ID_PARAMETER: Final = OpenApiParameter(
    "map_id", OpenApiTypes.UUID, OpenApiParameter.PATH, description="Map id."
)
SINCE_PARAMETER: Final = OpenApiParameter(
    "since",
    {"type": "integer", "minimum": 0, "maximum": MAX_SAFE_INTEGER},
    OpenApiParameter.QUERY,
    description=(
        "Catch-up: operations with seq > since, ascending; since is a map version "
        "(0 to the current version, 422 otherwise). STALE_MAP (410) when the map is "
        f"more than {selectors.CATCH_UP_LIMIT} operations ahead. Exactly one of since and "
        "before is required."
    ),
)
BEFORE_PARAMETER: Final = OpenApiParameter(
    "before",
    {"type": "integer", "minimum": 1, "maximum": MAX_SAFE_INTEGER},
    OpenApiParameter.QUERY,
    description="History: operations with seq < before (1 to 2^53-1), newest first.",
)
PAGE_SIZE_PARAMETER: Final = OpenApiParameter(
    "page_size",
    {"type": "integer", "minimum": 1, "maximum": MAX_PAGE_SIZE},
    OpenApiParameter.QUERY,
    description=f"Operations per page, 1 to {MAX_PAGE_SIZE} (default {MAX_PAGE_SIZE}).",
)


def _map(request: Request, map_id: str, action: Action) -> Map:
    found = map_selectors.get_map_for_member(map_selectors.parse_id(map_id), request_user(request))
    require(found.role, action)
    return found.map


def _integer(request: Request, name: str, *, minimum: int, maximum: int) -> int | None:
    """Parse an integer query parameter within ``minimum..maximum`` (422 otherwise).

    ``since`` and ``before`` use the bounds of the contract's map-version and
    seq types (``0..2**53-1`` and ``1..2**53-1``), like the bodies do.
    """
    raw = request.query_params.get(name)
    if raw is None:
        return None
    if _DIGITS.fullmatch(raw) is None or not minimum <= int(raw) <= maximum:
        raise DomainValidationError(errors={name: ["Must be an integer in range."]})
    return int(raw)


def _operation_response(result: OperationResult) -> Response:
    status = HTTPStatus.CREATED if result.created else HTTPStatus.OK
    return Response(result.operation, status=status)


class _SubmitThrottled:
    """Throttle state-changing requests only."""

    def get_throttles(self) -> list[BaseThrottle]:
        """Throttle POST with :class:`OperationThrottle`."""
        request: Request = self.request  # type: ignore[attr-defined]
        return [OperationThrottle()] if request.method == "POST" else []


class OperationListView(_SubmitThrottled, PrivateMixin, APIView):
    """The operation log of a map."""

    @extend_schema(
        tags=TAGS,
        operation_id="operations_list",
        parameters=[MAP_ID_PARAMETER, SINCE_PARAMETER, BEFORE_PARAMETER, PAGE_SIZE_PARAMETER],
        responses={200: serializers.OperationPage, **problems(401, 404, 410, 422, 503)},
        description=(
            "Any member, archived maps included. ?since=<seq> is the catch-up after a gap or "
            "a reconnect; ?before=<seq> pages through the history."
        ),
    )
    def get(self, request: Request, map_id: str) -> Response:
        """Read operations of a map."""
        with map_selectors.authorized_read(
            map_selectors.parse_id(map_id), request_user(request), Action.READ
        ) as member:
            found = member.map
            since = _integer(request, "since", minimum=0, maximum=MAX_SAFE_INTEGER)
            before = _integer(request, "before", minimum=1, maximum=MAX_SAFE_INTEGER)
            page_size = _integer(request, "page_size", minimum=1, maximum=MAX_PAGE_SIZE)
            limit = page_size or MAX_PAGE_SIZE
            if (since is None) == (before is None):
                raise DomainValidationError(
                    errors={"since": ["Give exactly one of since and before."]}
                )
            if since is not None:
                if since > found.version:
                    raise DomainValidationError(errors={"since": ["Ahead of the map version."]})
                if found.version - since > selectors.CATCH_UP_LIMIT:
                    raise StaleMap
                rows = selectors.operations_since(found.pk, since, limit + 1)
                param = "since"
            else:
                rows = selectors.operations_before(found.pk, before or 0, limit + 1)
                param = "before"
        results = rows[:limit]
        next_url = None
        if len(rows) > limit:
            next_url = replace_query_param(request.build_absolute_uri(), param, results[-1]["seq"])
        return Response({"next": next_url, "results": results})

    @extend_schema(
        tags=TAGS,
        operation_id="operations_create",
        parameters=[MAP_ID_PARAMETER],
        request=serializers.OperationSubmissionBody,
        responses={
            201: serializers.CanonicalOperationBody,
            200: serializers.CanonicalOperationBody,
            **problems(400, 401, 403, 404, 409, 415, 422, 429, 503),
        },
        description=(
            "Owners and editors. Applies one operation and returns the canonical operation "
            "(201). Resubmitting the same client_id and client_seq with the same payload "
            "returns the stored operation (200); with a different payload IDEMPOTENCY_MISMATCH."
        ),
    )
    def post(self, request: Request, map_id: str) -> Response:
        """Submit an operation."""
        found = _map(request, map_id, Action.SUBMIT_OPS)
        submission = parsing.parse_submission(request.data)
        result = services.apply_operation(
            map_id=found.pk,
            actor=request_user(request),
            submission=submission,
            session_id=request_session_id(request),
        )
        return _operation_response(result)


_UNDO_REDO_RESPONSES: Final[dict[Any, Any]] = {
    201: serializers.CanonicalOperationBody,
    200: serializers.CanonicalOperationBody,
    **problems(400, 401, 403, 404, 409, 415, 422, 429, 503),
}


class UndoView(_SubmitThrottled, PrivateMixin, APIView):
    """Undo the caller's latest operation in a map."""

    @extend_schema(
        tags=TAGS,
        operation_id="operations_undo",
        parameters=[MAP_ID_PARAMETER],
        request=UndoRedoRequest,
        responses=_UNDO_REDO_RESPONSES,
        description=(
            "Owners and editors. expected_target_seq is the seq of the operation to undo. "
            "NOTHING_TO_UNDO (404) without a target; UNDO_CONFLICT (409) with the sub-reason "
            "in detail: TARGET_CHANGED, FIELD_CHANGED, SUBTREE_CHANGED, PARENT_DELETED, CYCLE, "
            "INVALID_ANCHOR or LIMIT_EXCEEDED."
        ),
    )
    def post(self, request: Request, map_id: str) -> Response:
        """Undo."""
        found = _map(request, map_id, Action.SUBMIT_OPS)
        body = parsing.parse_undo_redo(request.data)
        result = services.undo(
            map_id=found.pk,
            actor=request_user(request),
            request=body,
            session_id=request_session_id(request),
        )
        return _operation_response(result)


class RedoView(_SubmitThrottled, PrivateMixin, APIView):
    """Redo the caller's latest undo in a map."""

    @extend_schema(
        tags=TAGS,
        operation_id="operations_redo",
        parameters=[MAP_ID_PARAMETER],
        request=UndoRedoRequest,
        responses=_UNDO_REDO_RESPONSES,
        description=(
            "Owners and editors. expected_target_seq is the seq of the undo operation to redo. "
            "A new operation by the caller clears the redo chain. Errors as for undo."
        ),
    )
    def post(self, request: Request, map_id: str) -> Response:
        """Redo."""
        found = _map(request, map_id, Action.SUBMIT_OPS)
        body = parsing.parse_undo_redo(request.data)
        result = services.redo(
            map_id=found.pk,
            actor=request_user(request),
            request=body,
            session_id=request_session_id(request),
        )
        return _operation_response(result)
