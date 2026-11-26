"""Export endpoint under ``/api/v1/`` (thin).

The map is resolved through the caller's membership first (non-members get
404), then the query is validated. The caller must get one of their export
slots (:mod:`apps.exports.concurrency`); the document is then read from one
consistent snapshot, measured against ``LATTICE_EXPORT_MAX_BYTES`` by a
rendering pass that keeps nothing, and only then streamed as a download with
an exact ``Content-Length``. Every refusal happens before the first byte and
is a Problem Details document. The slot is released when the response is
closed (sent, failed or abandoned by the client).
"""

from __future__ import annotations

from enum import StrEnum
from typing import TYPE_CHECKING, Final

from django.conf import settings
from django.core.handlers.asgi import ASGIRequest
from django.http import StreamingHttpResponse
from django.utils import timezone
from django.utils.http import content_disposition_header
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework.negotiation import BaseContentNegotiation
from rest_framework.views import APIView

from apps.accounts.authentication import request_user
from apps.exports import concurrency, renderers, selectors, serializers
from apps.exports.throttles import ExportThrottle
from apps.maps import limits
from apps.maps import selectors as map_selectors
from apps.workspaces.permissions import Action, require
from apps.workspaces.views import PrivateMixin
from common.exceptions import DomainValidationError
from common.openapi import problems

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Callable, Iterable, Iterator

    from rest_framework.parsers import BaseParser
    from rest_framework.renderers import BaseRenderer
    from rest_framework.request import Request

TAGS: Final = ["exports"]
# Name reported in LIMIT_EXCEEDED problems (``limit`` member).
MAX_EXPORT_BYTES: Final = "MAX_EXPORT_BYTES"


class Kind(StrEnum):
    """Export formats (``?kind=``; ``?format=`` is reserved by DRF)."""

    MARKDOWN = "markdown"
    JSON = "json"


KIND_PARAMETER: Final = OpenApiParameter(
    "kind",
    OpenApiTypes.STR,
    OpenApiParameter.QUERY,
    required=True,
    enum=[kind.value for kind in Kind],
    description="markdown: nested bullet list; json: the snapshot plus export metadata.",
)
MAP_ID_PARAMETER: Final = OpenApiParameter(
    "map_id", OpenApiTypes.UUID, OpenApiParameter.PATH, description="Map id."
)


class FirstRendererNegotiation(BaseContentNegotiation):
    """Never refuse a request over its ``Accept`` header.

    A successful export is a download with its own content type; the only
    rendered bodies are Problem Details, which are always JSON.
    """

    def select_parser(self, request: Request, parsers: Iterable[BaseParser]) -> BaseParser | None:
        """Use the first parser (the endpoint takes no body)."""
        del request
        return next(iter(parsers), None)

    def select_renderer(
        self,
        request: Request,
        renderers: Iterable[BaseRenderer],
        format_suffix: str | None = None,
    ) -> tuple[BaseRenderer, str]:
        """Use the first renderer (JSON)."""
        del request, format_suffix
        first = next(iter(renderers))
        return first, first.media_type


class ChunkStream:
    """Response content for WSGI: the chunks, and the slot release on close."""

    def __init__(self, chunks: Iterator[bytes], release: Callable[[], None]) -> None:
        self._chunks = chunks
        self.close = release

    def __iter__(self) -> Iterator[bytes]:
        """Yield the chunks."""
        return self._chunks


class AsyncChunkStream:
    """Response content for ASGI, which would otherwise collect a sync stream into a list."""

    def __init__(self, chunks: Iterator[bytes], release: Callable[[], None]) -> None:
        self._chunks = chunks
        self.close = release

    def __aiter__(self) -> AsyncIterator[bytes]:
        """Yield the chunks (each is rendered between two sends)."""
        return self._stream()

    async def _stream(self) -> AsyncIterator[bytes]:
        for chunk in self._chunks:
            yield chunk


def _kind(request: Request) -> Kind:
    raw = request.query_params.get("kind")
    try:
        return Kind(raw or "")
    except ValueError:
        choices = ", ".join(kind.value for kind in Kind)
        raise DomainValidationError(errors={"kind": [f"Must be one of: {choices}."]}) from None


def _render(kind: Kind, source: selectors.ExportSource) -> Callable[[], Iterator[bytes]]:
    if kind is Kind.MARKDOWN:
        return lambda: renderers.markdown_chunks(source)
    exported_at = timezone.now()
    return lambda: renderers.json_chunks(source, exported_at=exported_at)


def _measured(render: Callable[[], Iterator[bytes]]) -> int:
    """Return the document size, or refuse it when it exceeds the byte budget."""
    budget = int(settings.LATTICE_EXPORT_MAX_BYTES)
    size = renderers.measure(render(), limit=budget)
    if size > budget:
        raise limits.LimitExceeded(MAX_EXPORT_BYTES, budget)
    return size


class MapExportView(PrivateMixin, APIView):
    """Download a map as Markdown or JSON."""

    content_negotiation_class = FirstRendererNegotiation
    throttle_classes = (ExportThrottle,)

    @extend_schema(
        tags=TAGS,
        operation_id="maps_export",
        parameters=[MAP_ID_PARAMETER, KIND_PARAMETER],
        responses={
            (200, "text/markdown"): OpenApiTypes.STR,
            (200, renderers.JSON_CONTENT_TYPE): serializers.JsonExportSerializer,
            **problems(401, 404, 409, 422, 429, 503),
        },
        description=(
            "Any member, archived maps included. Built from one consistent snapshot and "
            "always the complete live tree (per-user collapse is ignored); streamed as an "
            "attachment with an exact Content-Length. LIMIT_EXCEEDED (409) when the map holds "
            "more live nodes or links than the configured maximum or the document would exceed "
            "MAX_EXPORT_BYTES, decided before any byte is sent. RATE_LIMITED (429) when the "
            "per-user rate or the per-user number of exports in progress is exhausted; "
            "SERVICE_UNAVAILABLE (503) when the read could not get its locks in time."
        ),
    )
    def get(self, request: Request, map_id: str) -> StreamingHttpResponse:
        """Export a map."""
        user = request_user(request)
        found = map_selectors.get_map_for_member(map_selectors.parse_id(map_id), user)
        require(found.role, Action.READ)
        kind = _kind(request)
        slot = concurrency.acquire(user)
        try:
            source = selectors.export_source(found.map.pk, user)
            render = _render(kind, source)
            size = _measured(render)
            stream_class = (
                AsyncChunkStream if isinstance(request._request, ASGIRequest) else ChunkStream  # noqa: SLF001
            )
            content_type = (
                renderers.MARKDOWN_CONTENT_TYPE
                if kind is Kind.MARKDOWN
                else renderers.JSON_CONTENT_TYPE
            )
            response = StreamingHttpResponse(
                stream_class(render(), slot.release), content_type=content_type
            )
        except BaseException:
            slot.release()
            raise
        extension = "md" if kind is Kind.MARKDOWN else "json"
        response["Content-Length"] = str(size)
        response["Content-Disposition"] = content_disposition_header(
            as_attachment=True, filename=renderers.filename(source.title, extension)
        )
        return response
