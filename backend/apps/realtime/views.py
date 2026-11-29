"""``POST /api/v1/realtime/tickets/``: a one-time ticket for the map socket (thin)."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, Final

from drf_spectacular.utils import extend_schema
from pydantic import TypeAdapter, ValidationError
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.authentication import request_session_id, request_user
from apps.maps import selectors as map_selectors
from apps.maps.errors import MapArchived
from apps.realtime import tickets
from apps.realtime.schemas import IssuedTicket, TicketCreate
from apps.realtime.throttles import TicketThrottle
from apps.workspaces.permissions import Action, require
from apps.workspaces.views import PrivateMixin
from common.exceptions import DomainValidationError
from common.openapi import problems

if TYPE_CHECKING:
    from rest_framework.request import Request

_REQUEST: Final[TypeAdapter[TicketCreate]] = TypeAdapter(TicketCreate)


def _parse(data: object) -> TicketCreate:
    try:
        return _REQUEST.validate_python(data)
    except ValidationError as error:
        errors: dict[str, list[str]] = {}
        for item in error.errors(include_url=False, include_input=False):
            path = ".".join(str(part) for part in item["loc"]) or "non_field_errors"
            errors.setdefault(path, []).append(item["msg"])
        raise DomainValidationError(errors=errors) from None


class TicketView(PrivateMixin, APIView):
    """Issue realtime tickets."""

    throttle_classes = (TicketThrottle,)

    @extend_schema(
        tags=["realtime"],
        operation_id="realtime_tickets_create",
        request=TicketCreate,
        responses={
            201: IssuedTicket,
            **problems(400, 401, 404, 409, 415, 422, 429, 503),
        },
        description=(
            "Any member of the map's workspace. Returns an opaque one-time ticket for "
            "ws/maps/{map_id}/?ticket=<ticket> or for auth.renew on an open socket of that "
            "map. It is bound to the caller, the caller's session and the map, expires after "
            "expires_in seconds and is consumed by its first use. MAP_ARCHIVED (409) for an "
            "archived map."
        ),
    )
    def post(self, request: Request) -> Response:
        """Issue a ticket."""
        body = _parse(request.data)
        user = request_user(request)
        found = map_selectors.get_map_for_member(body.map_id, user)
        require(found.role, Action.OWN_VIEW_STATE)
        if found.map.archived_at is not None:
            raise MapArchived
        ticket = tickets.issue(
            user_id=user.pk, session_id=request_session_id(request), map_id=found.map.pk
        )
        document = IssuedTicket(ticket=ticket, expires_in=tickets.ttl_seconds())
        return Response(document.model_dump(mode="json"), status=HTTPStatus.CREATED)
