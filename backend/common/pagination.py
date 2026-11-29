"""Keyset (cursor) pagination shared by every list endpoint.

Views opt in to client-chosen ordering by declaring an allowlist::

    class MemberList(ListAPIView):
        ordering_fields = ("joined_at", "role")
        default_ordering = "-joined_at"

``?ordering=<field>`` or ``?ordering=-<field>`` must name an allowlisted
field; anything else is rejected with ``INVALID_PAYLOAD``. ``id`` is always the
tiebreaker in the same direction, so the order is total.

The cursor holds the position of a row as the pair ``(value, id)`` and the
next page is selected with a lexicographic comparison on that pair
(``value > v OR (value = v AND id > i)``). Unlike DRF's cursor, which keeps
only the first ordering value plus an offset capped at 1000, this terminates
and visits every row exactly once however many rows share a value. Ordering
fields must be non-null; values only reach the ORM as query parameters, never
as SQL text.
"""

from __future__ import annotations

import base64
import binascii
import json
import re
from typing import TYPE_CHECKING, Any, ClassVar

from django.core.exceptions import ImproperlyConfigured
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db.models import Q
from rest_framework.exceptions import ValidationError
from rest_framework.pagination import BasePagination
from rest_framework.response import Response
from rest_framework.utils.urls import replace_query_param

if TYPE_CHECKING:
    from django.db.models import Field, Model, QuerySet
    from rest_framework.request import Request
    from rest_framework.views import APIView

MAX_PAGE_SIZE = 500
TIEBREAKER = "id"
INVALID_CURSOR = "Invalid cursor."
INVALID_PAGE_SIZE = "Enter a positive integer."
ASCII_DIGITS = re.compile(r"[0-9]+")
# A cursor holds one ordering value and an id; anything longer is not ours.
MAX_CURSOR_LENGTH = 1024
MAX_CURSOR_VALUE_LENGTH = 512


class CursorPagination(BasePagination):
    """Opaque-cursor keyset pagination with an allowlisted ``?ordering`` parameter."""

    page_size: ClassVar[int] = 50
    max_page_size: ClassVar[int] = MAX_PAGE_SIZE
    cursor_query_param: ClassVar[str] = "cursor"
    page_size_query_param: ClassVar[str] = "page_size"
    ordering_param: ClassVar[str] = "ordering"
    default_ordering: ClassVar[str] = "-created_at"

    def get_ordering(self, request: Request, view: APIView | None) -> tuple[str, bool]:
        """Return the validated ordering field and whether it is descending."""
        allowed: tuple[str, ...] = tuple(getattr(view, "ordering_fields", ()))
        default: str = getattr(view, "default_ordering", self.default_ordering)
        requested = request.query_params.get(self.ordering_param)
        value = default if requested is None else requested.strip()
        field = value.removeprefix("-")
        if requested is not None and field not in (*allowed, TIEBREAKER):
            raise ValidationError({self.ordering_param: ["Unsupported ordering field."]})
        return field, value.startswith("-")

    def get_page_size(self, request: Request) -> int:
        """Return ``?page_size`` capped at ``max_page_size``, or the default when absent.

        Anything but a positive ASCII integer is rejected with ``INVALID_PAYLOAD``.
        """
        raw = request.query_params.get(self.page_size_query_param)
        if raw is None:
            return self.page_size
        digits = raw.lstrip("0")
        if not digits or not ASCII_DIGITS.fullmatch(digits):
            raise ValidationError({self.page_size_query_param: [INVALID_PAGE_SIZE]})
        # Longer strings exceed any cap (and int() refuses more than 4300 digits).
        if len(digits) > len(str(self.max_page_size)):
            return self.max_page_size
        return min(int(digits), self.max_page_size)

    # Keyset paging needs a QuerySet, not an arbitrary sequence.
    def paginate_queryset(
        self,
        queryset: QuerySet[Any],  # type: ignore[override]
        request: Request,
        view: APIView | None = None,
    ) -> list[Any]:
        """Return one page of ``queryset`` and remember the links to its neighbours."""
        field, descending = self.get_ordering(request, view)
        model_field = self._model_field(queryset.model, field)
        page_size = self.get_page_size(request)
        position = self._decode_cursor(request, model_field)
        backwards = position is not None and position[2]
        # The query runs in the requested order, or reversed when paging backwards.
        query_descending = descending != backwards
        prefix = "-" if query_descending else ""
        order = (
            (f"{prefix}{field}",)
            if field == TIEBREAKER
            else (
                f"{prefix}{field}",
                f"{prefix}{TIEBREAKER}",
            )
        )
        rows = queryset.order_by(*order)
        if position is not None:
            rows = rows.filter(self._after(field, position[0], position[1], query_descending))
        page = list(rows[: page_size + 1])
        has_more = len(page) > page_size
        page = page[:page_size]
        if backwards:
            page.reverse()

        self.request = request
        self.base_url = request.build_absolute_uri()
        self.next_position = None
        self.previous_position = None
        if page:
            first, last = page[0], page[-1]
            has_next = has_more if not backwards else True
            has_previous = (position is not None) if not backwards else has_more
            if has_next:
                self.next_position = (getattr(last, field), last.pk, False)
            if has_previous:
                self.previous_position = (getattr(first, field), first.pk, True)
        return page

    @staticmethod
    def _model_field(model: type[Model], name: str) -> Field[Any, Any]:
        field = model._meta.get_field(name)  # noqa: SLF001 - Django's public meta API
        if getattr(field, "null", False):
            msg = f"Cursor ordering field {model.__name__}.{name} must not be nullable."
            raise ImproperlyConfigured(msg)
        return field  # type: ignore[return-value]

    @staticmethod
    def _after(field: str, value: object, pk: object, descending: bool) -> Q:  # noqa: FBT001
        """Rows strictly after ``(value, pk)`` in the query order."""
        op = "lt" if descending else "gt"
        if field == TIEBREAKER:
            return Q(**{f"{TIEBREAKER}__{op}": pk})
        return Q(**{f"{field}__{op}": value}) | Q(**{field: value, f"{TIEBREAKER}__{op}": pk})

    def _encode_cursor(self, position: tuple[Any, Any, bool]) -> str:
        value, pk, backwards = position
        payload = {"v": value.isoformat() if hasattr(value, "isoformat") else str(value)}
        payload |= {"i": str(pk), "b": int(backwards)}
        raw = json.dumps(payload, separators=(",", ":")).encode()
        token = base64.urlsafe_b64encode(raw).decode().rstrip("=")
        return replace_query_param(self.base_url, self.cursor_query_param, token)

    def _decode_cursor(
        self, request: Request, field: Field[Any, Any]
    ) -> tuple[Any, Any, bool] | None:
        token = request.query_params.get(self.cursor_query_param)
        if token is None:
            return None
        value, pk, backwards = self._load_payload(token)
        pk_field = field.model._meta.pk  # noqa: SLF001
        try:
            converted = field.to_python(value), pk_field.to_python(pk)
        except DjangoValidationError, TypeError, ValueError, OverflowError:
            raise ValidationError({self.cursor_query_param: [INVALID_CURSOR]}) from None
        return converted[0], converted[1], backwards

    def _load_payload(self, token: str) -> tuple[str, str, bool]:
        """Decode a cursor; every member must be a string except a 0/1 direction."""
        payload: object = None
        if len(token) <= MAX_CURSOR_LENGTH:
            try:
                payload = json.loads(base64.urlsafe_b64decode(token + "=" * (-len(token) % 4)))
            except binascii.Error, ValueError:
                payload = None
        if (
            not isinstance(payload, dict)
            or set(payload) != {"v", "i", "b"}
            or not isinstance(payload["v"], str)
            or not isinstance(payload["i"], str)
            or type(payload["b"]) is not int
            or payload["b"] not in {0, 1}
            or len(payload["v"]) > MAX_CURSOR_VALUE_LENGTH
        ):
            raise ValidationError({self.cursor_query_param: [INVALID_CURSOR]})
        return payload["v"], payload["i"], payload["b"] == 1

    def get_next_link(self) -> str | None:
        """Return the URL of the next page."""
        return None if self.next_position is None else self._encode_cursor(self.next_position)

    def get_previous_link(self) -> str | None:
        """Return the URL of the previous page."""
        if self.previous_position is None:
            return None
        return self._encode_cursor(self.previous_position)

    def get_paginated_response(self, data: Any) -> Response:  # noqa: ANN401
        """Wrap a page as ``{next, previous, results}``."""
        return Response(
            {"next": self.get_next_link(), "previous": self.get_previous_link(), "results": data}
        )

    def get_paginated_response_schema(self, schema: dict[str, Any]) -> dict[str, Any]:
        """OpenAPI 3.1 schema of the paginated envelope (links may be null)."""
        link = {"type": ["string", "null"], "format": "uri"}
        return {
            "type": "object",
            "required": ["next", "previous", "results"],
            "properties": {"next": link, "previous": link, "results": schema},
        }

    def get_schema_operation_parameters(self, view: APIView) -> list[dict[str, Any]]:
        """Document ``cursor``, ``page_size`` and (when allowlisted) ``ordering``."""
        parameters: list[dict[str, Any]] = [
            {
                "name": self.cursor_query_param,
                "required": False,
                "in": "query",
                "description": "Opaque position from a previous response's next/previous link.",
                "schema": {"type": "string"},
            },
            {
                "name": self.page_size_query_param,
                "required": False,
                "in": "query",
                "description": (
                    f"Results per page (default {self.page_size}); larger values than "
                    f"{self.max_page_size} are capped at {self.max_page_size}."
                ),
                "schema": {"type": "integer", "minimum": 1},
            },
        ]
        allowed: tuple[str, ...] = tuple(getattr(view, "ordering_fields", ()))
        if allowed:
            choices = [option for field in allowed for option in (field, f"-{field}")]
            parameters.append(
                {
                    "name": self.ordering_param,
                    "required": False,
                    "in": "query",
                    "description": "Sort field; prefix with '-' for descending order.",
                    "schema": {"type": "string", "enum": choices},
                }
            )
        return parameters
