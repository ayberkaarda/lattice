"""Map, snapshot and view-state endpoints under ``/api/v1/`` (thin).

Every view resolves the map or workspace through the caller's membership
first: non-members get 404 for every map URL, members whose role does not
allow the action get 403, and only then is the body validated. Services
repeat the role check under the map (or workspace) lock.
"""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, Any, ClassVar

from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework import generics
from rest_framework.exceptions import ValidationError
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.authentication import request_user
from apps.maps import selectors, serializers, services, view_state
from apps.maps.throttles import DuplicateThrottle
from apps.workspaces import selectors as workspace_selectors
from apps.workspaces.permissions import Action, require
from apps.workspaces.views import SLUG_PARAMETER, PrivateMixin
from common.openapi import problems

if TYPE_CHECKING:
    import uuid

    from django.db.models import QuerySet
    from rest_framework.request import Request

    from apps.maps.models import Map

MAP_TAGS = ["maps"]
VIEW_STATE_TAGS = ["view-state"]

MAP_ID_PARAMETER = OpenApiParameter(
    "map_id", OpenApiTypes.UUID, OpenApiParameter.PATH, description="Map id."
)
NODE_ID_PARAMETER = OpenApiParameter(
    "node_id", OpenApiTypes.UUID, OpenApiParameter.PATH, description="Node id."
)
SEARCH_PARAMETER = OpenApiParameter(
    "search",
    OpenApiTypes.STR,
    OpenApiParameter.QUERY,
    description="Case-insensitive substring of the title.",
)
ARCHIVED_PARAMETER = OpenApiParameter(
    "archived",
    OpenApiTypes.BOOL,
    OpenApiParameter.QUERY,
    description="true: only archived maps; false: only active maps; absent: both.",
)


def _map(request: Request, map_id: str, action: Action) -> Map:
    """Return a map of a workspace the caller belongs to, after checking ``action``."""
    found = selectors.get_map_for_member(selectors.parse_id(map_id), request_user(request))
    require(found.role, action)
    return found.map


def _map_response(request: Request, map_id: uuid.UUID, status: int = HTTPStatus.OK) -> Response:
    """Serialise a map inside the authorized read protocol."""
    user = request_user(request)
    with selectors.authorized_read(map_id, user, Action.READ):
        found = selectors.get_map_for_member(map_id, user, counts=True)
        return Response(serializers.MapSerializer(found.map).data, status=status)


def _flag(request: Request, name: str) -> bool | None:
    raw = request.query_params.get(name)
    if raw is None:
        return None
    if raw in {"true", "false"}:
        return raw == "true"
    raise ValidationError({name: ["Must be true or false."]})


# ---------------------------------------------------------------- maps


class MapListView(PrivateMixin, generics.ListAPIView["Map"]):
    """Maps of a workspace; creating one also creates its root node."""

    serializer_class = serializers.MapSerializer
    ordering_fields: ClassVar[tuple[str, ...]] = ("updated_at", "created_at", "title")
    default_ordering = "-updated_at"
    workspace_id: uuid.UUID

    def list(self, request: Request, *args: Any, **kwargs: Any) -> Response:  # noqa: ANN401
        """Evaluate and serialise the page inside the authorized workspace read."""
        user = request_user(request)
        membership = workspace_selectors.get_membership(self.kwargs["slug"], user)
        require(membership.role, Action.READ)
        self.workspace_id = membership.workspace_id
        with selectors.authorized_workspace_read(membership.workspace_id, user, Action.READ):
            return super().list(request, *args, **kwargs)

    def get_queryset(self) -> QuerySet[Map]:
        """Return the maps of the authorized workspace, filtered by the query."""
        maps = selectors.maps_of_workspace(self.workspace_id)
        search = self.request.query_params.get("search", "").strip()
        if len(search) > serializers.SEARCH_MAX_LENGTH:
            raise ValidationError({"search": ["Too long."]})
        if search:
            maps = maps.filter(title__icontains=search)
        archived = _flag(self.request, "archived")
        if archived is not None:
            maps = maps.filter(archived_at__isnull=not archived)
        return maps

    @extend_schema(
        tags=MAP_TAGS,
        operation_id="maps_list",
        parameters=[SLUG_PARAMETER, SEARCH_PARAMETER, ARCHIVED_PARAMETER],
        responses={200: serializers.MapSerializer(many=True), **problems(401, 404, 422, 503)},
    )
    def get(self, request: Request, *args: Any, **kwargs: Any) -> Response:  # noqa: ANN401
        """List the maps of a workspace."""
        return super().get(request, *args, **kwargs)

    @extend_schema(
        tags=MAP_TAGS,
        operation_id="maps_create",
        parameters=[SLUG_PARAMETER],
        request=serializers.MapWriteSerializer,
        responses={
            201: serializers.MapSerializer,
            **problems(400, 401, 403, 404, 409, 415, 422, 503),
        },
        description=(
            "Owners and editors. Creates the map and its root node atomically; the map "
            "starts at version 0. LIMIT_EXCEEDED (409) when the workspace has reached its "
            "map limit."
        ),
    )
    def post(self, request: Request, slug: str) -> Response:
        """Create a map."""
        membership = workspace_selectors.get_membership(slug, request_user(request))
        require(membership.role, Action.WRITE_MAPS)
        data = serializers.MapWriteSerializer(data=request.data)
        data.is_valid(raise_exception=True)
        created = services.create_map(
            workspace_id=membership.workspace_id,
            actor=request_user(request),
            title=data.validated_data["title"],
        )
        return _map_response(request, created.pk, HTTPStatus.CREATED)


class MapDetailView(PrivateMixin, APIView):
    """One map."""

    @extend_schema(
        tags=MAP_TAGS,
        operation_id="maps_retrieve",
        parameters=[MAP_ID_PARAMETER],
        responses={200: serializers.MapSerializer, **problems(401, 404, 503)},
    )
    def get(self, request: Request, map_id: str) -> Response:
        """Read a map."""
        return _map_response(request, _map(request, map_id, Action.READ).pk)

    @extend_schema(
        tags=MAP_TAGS,
        operation_id="maps_update",
        parameters=[MAP_ID_PARAMETER],
        request=serializers.MapWriteSerializer,
        responses={
            200: serializers.MapSerializer,
            **problems(400, 401, 403, 404, 409, 415, 422, 503),
        },
        description=(
            "Owners and editors. Writes title only; settings change through the "
            "map.update_settings operation. MAP_ARCHIVED for an archived map."
        ),
    )
    def patch(self, request: Request, map_id: str) -> Response:
        """Rename a map."""
        found = _map(request, map_id, Action.WRITE_MAPS)
        data = serializers.MapWriteSerializer(data=request.data, partial=True)
        data.is_valid(raise_exception=True)
        if "title" in data.validated_data:
            services.rename_map(
                map_id=found.pk, actor=request_user(request), title=data.validated_data["title"]
            )
        return _map_response(request, found.pk)


class MapArchiveView(PrivateMixin, APIView):
    """Archive a map."""

    @extend_schema(
        tags=MAP_TAGS,
        operation_id="maps_archive",
        parameters=[MAP_ID_PARAMETER],
        request=None,
        responses={200: serializers.MapSerializer, **problems(401, 403, 404, 503)},
        description=(
            "Owners only. An archived map rejects operations with MAP_ARCHIVED and loses "
            "every member's view state. Archiving an archived map changes nothing."
        ),
    )
    def post(self, request: Request, map_id: str) -> Response:
        """Archive a map."""
        found = _map(request, map_id, Action.ARCHIVE_MAPS)
        services.archive_map(map_id=found.pk, actor=request_user(request))
        return _map_response(request, found.pk)


class MapUnarchiveView(PrivateMixin, APIView):
    """Unarchive a map."""

    @extend_schema(
        tags=MAP_TAGS,
        operation_id="maps_unarchive",
        parameters=[MAP_ID_PARAMETER],
        request=None,
        responses={200: serializers.MapSerializer, **problems(401, 403, 404, 503)},
        description="Owners only. Unarchiving an active map changes nothing.",
    )
    def post(self, request: Request, map_id: str) -> Response:
        """Unarchive a map."""
        found = _map(request, map_id, Action.ARCHIVE_MAPS)
        services.unarchive_map(map_id=found.pk, actor=request_user(request))
        return _map_response(request, found.pk)


class MapSnapshotView(PrivateMixin, APIView):
    """The canonical load of a map."""

    @extend_schema(
        tags=MAP_TAGS,
        operation_id="maps_snapshot",
        parameters=[MAP_ID_PARAMETER],
        responses={200: serializers.SnapshotSerializer, **problems(401, 404, 503)},
        description=(
            "Version, settings, live nodes and live links read from one consistent "
            "database snapshot: version is the seq of the latest operation they reflect."
        ),
    )
    def get(self, request: Request, map_id: str) -> Response:
        """Load a map."""
        map_pk = selectors.parse_id(map_id)
        with selectors.authorized_read(map_pk, request_user(request), Action.READ):
            snap = selectors.snapshot(map_pk)
        return Response(
            {
                "map_id": snap.map_id,
                "version": snap.version,
                "settings": snap.settings,
                "nodes": snap.nodes,
                "links": snap.links,
            }
        )


# ---------------------------------------------------------------- view state


class ViewStateView(PrivateMixin, APIView):
    """The caller's view state of a map."""

    @extend_schema(
        tags=VIEW_STATE_TAGS,
        operation_id="view_state_retrieve",
        parameters=[MAP_ID_PARAMETER],
        responses={200: serializers.ViewStateSerializer, **problems(401, 404, 503)},
    )
    def get(self, request: Request, map_id: str) -> Response:
        """Read my collapsed nodes."""
        user = request_user(request)
        map_pk = selectors.parse_id(map_id)
        with selectors.authorized_read(map_pk, user, Action.OWN_VIEW_STATE):
            collapsed = selectors.collapsed_node_ids(map_pk, user)
        return Response({"collapsed": collapsed})


class NodeViewStateView(PrivateMixin, APIView):
    """The caller's view state of one node."""

    @extend_schema(
        tags=VIEW_STATE_TAGS,
        operation_id="view_state_node_update",
        parameters=[MAP_ID_PARAMETER, NODE_ID_PARAMETER],
        request=serializers.NodeViewStateWriteSerializer,
        responses={
            200: serializers.NodeViewStateSerializer,
            **problems(400, 401, 404, 409, 415, 422, 503),
        },
        description=(
            "Any member, for themselves. The node must be a live node of the map "
            "(NODE_DELETED otherwise); MAP_ARCHIVED for an archived map."
        ),
    )
    def put(self, request: Request, map_id: str, node_id: str) -> Response:
        """Set collapsed for a node."""
        found = _map(request, map_id, Action.OWN_VIEW_STATE)
        node = selectors.parse_id(node_id)
        data = serializers.NodeViewStateWriteSerializer(data=request.data)
        data.is_valid(raise_exception=True)
        collapsed = data.validated_data["collapsed"]
        view_state.set_collapsed(
            map_id=found.pk, actor=request_user(request), node_id=node, collapsed=collapsed
        )
        return Response({"node_id": node, "collapsed": collapsed})

    @extend_schema(
        tags=VIEW_STATE_TAGS,
        operation_id="view_state_node_destroy",
        parameters=[MAP_ID_PARAMETER, NODE_ID_PARAMETER],
        responses={204: None, **problems(401, 404, 409, 503)},
        description="Any member, for themselves. MAP_ARCHIVED for an archived map.",
    )
    def delete(self, request: Request, map_id: str, node_id: str) -> Response:
        """Clear the view state of a node."""
        found = _map(request, map_id, Action.OWN_VIEW_STATE)
        view_state.clear(
            map_id=found.pk, actor=request_user(request), node_id=selectors.parse_id(node_id)
        )
        return Response(status=HTTPStatus.NO_CONTENT)


# ---------------------------------------------------------------- duplicate


class MapDuplicateView(PrivateMixin, APIView):
    """Copy a map into a new map."""

    throttle_classes = (DuplicateThrottle,)

    @extend_schema(
        tags=MAP_TAGS,
        operation_id="maps_duplicate",
        parameters=[MAP_ID_PARAMETER],
        request=serializers.MapDuplicateSerializer,
        responses={
            201: serializers.MapSerializer,
            **problems(400, 401, 403, 404, 409, 415, 422, 429, 503),
        },
        description=(
            "Owners and editors of the source workspace, who must also be owners or editors of "
            "the destination workspace (default: the source's). Reads the source from one "
            "consistent snapshot and copies only live nodes and links with new ids and the "
            "same sibling keys; the copy starts at version 0 with an empty operation log and "
            "no view state. Archived maps may be copied. LIMIT_EXCEEDED (409) for the node, "
            "link, depth and maps-per-workspace limits. Throttled per user."
        ),
    )
    def post(self, request: Request, map_id: str) -> Response:
        """Duplicate a map."""
        found = _map(request, map_id, Action.WRITE_MAPS)
        data = serializers.MapDuplicateSerializer(data=request.data)
        data.is_valid(raise_exception=True)
        destination = found.workspace_id
        if "workspace" in data.validated_data:
            membership = workspace_selectors.get_membership(
                data.validated_data["workspace"], request_user(request)
            )
            require(membership.role, Action.WRITE_MAPS)
            destination = membership.workspace_id
        created = services.duplicate_map(
            map_id=found.pk,
            actor=request_user(request),
            workspace_id=destination,
            title=data.validated_data.get("title"),
        )
        return _map_response(request, created.pk, HTTPStatus.CREATED)
