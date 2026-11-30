"""Workspace, member and invitation endpoints under ``/api/v1/`` (thin).

Each view resolves the caller's membership first: non-members get 404 for
every workspace-scoped URL, members whose role does not allow the action get
403, and only then is the body validated. Services repeat the role check
under the workspace lock.
"""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, Any, ClassVar

from django.utils.cache import patch_cache_control
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework import generics
from rest_framework.permissions import BasePermission, IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.authentication import request_user
from apps.accounts.permissions import IsEmailVerified
from apps.accounts.throttles import InvitationThrottle
from apps.workspaces import selectors, serializers, services
from apps.workspaces.models import Role
from apps.workspaces.permissions import Action, require
from apps.workspaces.throttles import InvitationAcceptThrottle
from common.openapi import problems

if TYPE_CHECKING:
    from collections.abc import Sequence

    from django.db.models import QuerySet
    from rest_framework.request import Request
    from rest_framework.throttling import BaseThrottle

    from apps.workspaces.models import Invitation, Membership, Workspace

WORKSPACE_TAGS = ["workspaces"]
MEMBER_TAGS = ["members"]
INVITATION_TAGS = ["invitations"]

SLUG_PARAMETER = OpenApiParameter(
    "slug", OpenApiTypes.STR, OpenApiParameter.PATH, description="Workspace slug."
)
USER_ID_PARAMETER = OpenApiParameter(
    "user_id", OpenApiTypes.UUID, OpenApiParameter.PATH, description="Member's user id."
)
INVITATION_ID_PARAMETER = OpenApiParameter(
    "invitation_id", OpenApiTypes.UUID, OpenApiParameter.PATH, description="Invitation id."
)


class PrivateMixin:
    """Responses describe one member's view of a tenant: never cache them."""

    def finalize_response(
        self,
        request: Request,
        response: Response,
        *args: Any,  # noqa: ANN401
        **kwargs: Any,  # noqa: ANN401
    ) -> Response:
        """Add ``Cache-Control: no-store, private``."""
        response = super().finalize_response(request, response, *args, **kwargs)  # type: ignore[misc]
        patch_cache_control(response, no_store=True, private=True)
        return response


def _member(request: Request, slug: str, action: Action) -> Membership:
    """Return the caller's membership in ``slug`` after checking ``action``."""
    membership = selectors.get_membership(slug, request_user(request))
    require(membership.role, action)
    return membership


def _workspace_response(slug: str, request: Request, status: int = HTTPStatus.OK) -> Response:
    workspace = selectors.get_workspace_for_member(slug, request_user(request))
    return Response(serializers.WorkspaceSerializer(workspace).data, status=status)


# ---------------------------------------------------------------- workspaces


class WorkspaceListView(PrivateMixin, generics.ListAPIView["Workspace"]):
    """The caller's workspaces; creating one makes the caller its first owner."""

    serializer_class = serializers.WorkspaceSerializer
    ordering_fields: ClassVar[tuple[str, ...]] = ("created_at", "name")
    default_ordering = "-created_at"

    def get_permissions(self) -> Sequence[BasePermission]:
        """Require a verified email address for creating a workspace."""
        if self.request.method == "POST":
            return (IsAuthenticated(), IsEmailVerified())
        return (IsAuthenticated(),)

    def get_queryset(self) -> QuerySet[Workspace]:
        """Only workspaces the caller belongs to."""
        return selectors.workspaces_of(request_user(self.request))

    @extend_schema(
        tags=WORKSPACE_TAGS,
        operation_id="workspaces_list",
        responses={200: serializers.WorkspaceSerializer(many=True), **problems(401, 422)},
    )
    def get(self, request: Request, *args: Any, **kwargs: Any) -> Response:  # noqa: ANN401
        """List my workspaces."""
        return super().get(request, *args, **kwargs)

    @extend_schema(
        tags=WORKSPACE_TAGS,
        operation_id="workspaces_create",
        request=serializers.WorkspaceWriteSerializer,
        responses={201: serializers.WorkspaceSerializer, **problems(400, 401, 403, 415, 422, 503)},
        description="Verified users only. The slug is generated from the name and never changes.",
    )
    def post(self, request: Request) -> Response:
        """Create a workspace."""
        data = serializers.WorkspaceWriteSerializer(data=request.data)
        data.is_valid(raise_exception=True)
        workspace = services.create_workspace(
            creator=request_user(request), name=data.validated_data["name"]
        )
        return _workspace_response(str(workspace.slug), request, HTTPStatus.CREATED)


class WorkspaceDetailView(PrivateMixin, APIView):
    """One workspace."""

    @extend_schema(
        tags=WORKSPACE_TAGS,
        operation_id="workspaces_retrieve",
        parameters=[SLUG_PARAMETER],
        responses={200: serializers.WorkspaceSerializer, **problems(401, 404)},
    )
    def get(self, request: Request, slug: str) -> Response:
        """Read a workspace."""
        return _workspace_response(slug, request)

    @extend_schema(
        tags=WORKSPACE_TAGS,
        operation_id="workspaces_update",
        parameters=[SLUG_PARAMETER],
        request=serializers.WorkspaceWriteSerializer,
        responses={
            200: serializers.WorkspaceSerializer,
            **problems(400, 401, 403, 404, 415, 422, 503),
        },
        description="Owners only. Writes name only; the slug is immutable.",
    )
    def patch(self, request: Request, slug: str) -> Response:
        """Rename a workspace."""
        membership = _member(request, slug, Action.RENAME)
        data = serializers.WorkspaceWriteSerializer(data=request.data, partial=True)
        data.is_valid(raise_exception=True)
        if "name" in data.validated_data:
            services.rename_workspace(
                workspace_id=membership.workspace_id,
                actor=request_user(request),
                name=data.validated_data["name"],
            )
        return _workspace_response(slug, request)

    @extend_schema(
        tags=WORKSPACE_TAGS,
        operation_id="workspaces_destroy",
        parameters=[SLUG_PARAMETER],
        responses={204: None, **problems(401, 403, 404, 503)},
        description="Owners only. Deletes the workspace with its members and invitations.",
    )
    def delete(self, request: Request, slug: str) -> Response:
        """Delete a workspace."""
        membership = _member(request, slug, Action.DELETE)
        services.delete_workspace(workspace_id=membership.workspace_id, actor=request_user(request))
        return Response(status=HTTPStatus.NO_CONTENT)


# ---------------------------------------------------------------- members


class MemberListView(PrivateMixin, generics.ListAPIView["Membership"]):
    """Members of a workspace."""

    serializer_class = serializers.MemberSerializer
    ordering_fields: ClassVar[tuple[str, ...]] = ("joined_at",)
    default_ordering = "joined_at"

    def get_queryset(self) -> QuerySet[Membership]:
        """Members of a workspace the caller belongs to."""
        membership = _member(self.request, self.kwargs["slug"], Action.READ)
        return selectors.members_of(membership.workspace_id)

    @extend_schema(
        tags=MEMBER_TAGS,
        operation_id="members_list",
        parameters=[SLUG_PARAMETER],
        responses={200: serializers.MemberSerializer(many=True), **problems(401, 404, 422)},
    )
    def get(self, request: Request, *args: Any, **kwargs: Any) -> Response:  # noqa: ANN401
        """List members."""
        return super().get(request, *args, **kwargs)


class MemberDetailView(PrivateMixin, APIView):
    """One member of a workspace."""

    @extend_schema(
        tags=MEMBER_TAGS,
        operation_id="members_update",
        parameters=[SLUG_PARAMETER, USER_ID_PARAMETER],
        request=serializers.MemberRoleSerializer,
        responses={
            200: serializers.MemberSerializer,
            **problems(400, 401, 403, 404, 409, 415, 422, 503),
        },
        description="Owners only. Writes role only; the last owner cannot be demoted.",
    )
    def patch(self, request: Request, slug: str, user_id: str) -> Response:
        """Change a member's role."""
        membership = _member(request, slug, Action.MANAGE_MEMBERS)
        target_id = selectors.parse_id(user_id)
        data = serializers.MemberRoleSerializer(data=request.data, partial=True)
        data.is_valid(raise_exception=True)
        if "role" in data.validated_data:
            target = services.change_member_role(
                workspace_id=membership.workspace_id,
                actor=request_user(request),
                user_id=target_id,
                role=data.validated_data["role"],
            )
        else:
            target = selectors.get_member(membership.workspace_id, target_id)
        return Response(serializers.MemberSerializer(target).data)

    @extend_schema(
        tags=MEMBER_TAGS,
        operation_id="members_destroy",
        parameters=[SLUG_PARAMETER, USER_ID_PARAMETER],
        responses={204: None, **problems(401, 403, 404, 409, 503)},
        description=(
            "Owners remove any member; every member may remove themselves (leave). "
            "The last owner can neither be removed nor leave."
        ),
    )
    def delete(self, request: Request, slug: str, user_id: str) -> Response:
        """Remove a member or leave."""
        user = request_user(request)
        membership = selectors.get_membership(slug, user)
        target_id = selectors.parse_id(user_id)
        require(membership.role, Action.LEAVE if target_id == user.pk else Action.MANAGE_MEMBERS)
        services.remove_member(workspace_id=membership.workspace_id, actor=user, user_id=target_id)
        return Response(status=HTTPStatus.NO_CONTENT)


class OwnershipTransferView(PrivateMixin, APIView):
    """Hand ownership to another member and step down in one step."""

    @extend_schema(
        tags=MEMBER_TAGS,
        operation_id="members_transfer_ownership",
        parameters=[SLUG_PARAMETER],
        request=serializers.OwnershipTransferSerializer,
        responses={
            200: serializers.OwnershipTransferResultSerializer,
            **problems(400, 401, 403, 404, 409, 415, 422, 503),
        },
        description=(
            "Owners only. Makes another member an owner and changes the caller's role to "
            "own_role (editor by default, or viewer) in one transaction; the caller stays a "
            "member. A recipient who already owns the workspace is accepted. Refused with "
            "INVALID_PAYLOAD for the caller themselves, NOT_FOUND for a non-member and "
            "INACTIVE_USER for a deactivated account."
        ),
    )
    def post(self, request: Request, slug: str) -> Response:
        """Transfer ownership."""
        membership = _member(request, slug, Action.MANAGE_MEMBERS)
        data = serializers.OwnershipTransferSerializer(data=request.data)
        data.is_valid(raise_exception=True)
        result = services.transfer_ownership(
            workspace_id=membership.workspace_id,
            actor=request_user(request),
            user_id=data.validated_data["user_id"],
            own_role=Role(data.validated_data["own_role"]),
        )
        return Response(serializers.OwnershipTransferResultSerializer(result).data)


# ---------------------------------------------------------------- invitations


class InvitationListView(PrivateMixin, generics.ListAPIView["Invitation"]):
    """Pending invitations of a workspace (owners only)."""

    serializer_class = serializers.InvitationSerializer
    ordering_fields: ClassVar[tuple[str, ...]] = ("created_at", "expires_at")
    default_ordering = "-created_at"

    def get_throttles(self) -> list[BaseThrottle]:
        """Only sending invitations is throttled."""
        if self.request.method == "POST":
            return [InvitationThrottle()]
        return []

    def get_queryset(self) -> QuerySet[Invitation]:
        """Pending invitations of a workspace the caller owns."""
        membership = _member(self.request, self.kwargs["slug"], Action.MANAGE_MEMBERS)
        return selectors.pending_invitations_of(membership.workspace_id)

    @extend_schema(
        tags=INVITATION_TAGS,
        operation_id="invitations_list",
        parameters=[SLUG_PARAMETER],
        responses={
            200: serializers.InvitationSerializer(many=True),
            **problems(401, 403, 404, 422),
        },
    )
    def get(self, request: Request, *args: Any, **kwargs: Any) -> Response:  # noqa: ANN401
        """List pending invitations."""
        return super().get(request, *args, **kwargs)

    @extend_schema(
        tags=INVITATION_TAGS,
        operation_id="invitations_create",
        parameters=[SLUG_PARAMETER],
        request=serializers.InvitationCreateSerializer,
        responses={
            201: serializers.InvitationSerializer,
            **problems(400, 401, 403, 404, 409, 415, 422, 429, 503),
        },
        description=(
            "Owners only. Emails a link valid for 7 days. The response is the same whether "
            "or not the address has an account. Inviting an address again replaces its "
            "open invitation; current members are rejected with ALREADY_MEMBER."
        ),
    )
    def post(self, request: Request, slug: str) -> Response:
        """Invite someone."""
        membership = _member(request, slug, Action.MANAGE_MEMBERS)
        data = serializers.InvitationCreateSerializer(data=request.data)
        data.is_valid(raise_exception=True)
        invitation = services.invite(
            workspace_id=membership.workspace_id,
            actor=request_user(request),
            email=data.validated_data["email"],
            role=data.validated_data["role"],
        )
        return Response(
            serializers.InvitationSerializer(invitation).data, status=HTTPStatus.CREATED
        )


class InvitationDetailView(PrivateMixin, APIView):
    """One pending invitation."""

    @extend_schema(
        tags=INVITATION_TAGS,
        operation_id="invitations_destroy",
        parameters=[SLUG_PARAMETER, INVITATION_ID_PARAMETER],
        responses={204: None, **problems(401, 403, 404, 503)},
        description="Owners only. Revokes a pending invitation; its link stops working.",
    )
    def delete(self, request: Request, slug: str, invitation_id: str) -> Response:
        """Revoke an invitation."""
        membership = _member(request, slug, Action.MANAGE_MEMBERS)
        services.revoke_invitation(
            workspace_id=membership.workspace_id,
            actor=request_user(request),
            invitation_id=selectors.parse_id(invitation_id),
        )
        return Response(status=HTTPStatus.NO_CONTENT)


class InvitationAcceptView(PrivateMixin, APIView):
    """Accept an invitation with the token from its link."""

    permission_classes = (IsAuthenticated, IsEmailVerified)
    throttle_classes = (InvitationAcceptThrottle,)

    @extend_schema(
        tags=INVITATION_TAGS,
        operation_id="invitations_accept",
        request=serializers.InvitationAcceptSerializer,
        responses={
            200: serializers.WorkspaceSerializer,
            201: serializers.WorkspaceSerializer,
            **problems(400, 401, 403, 409, 415, 422, 429, 503),
        },
        description=(
            "Verified users whose email address the invitation was sent to. 201 when the "
            "membership is created, 200 when the same user retries after success. Every "
            "unusable token gets the same INVALID_TOKEN response; an existing member gets "
            "ALREADY_MEMBER and keeps their role."
        ),
    )
    def post(self, request: Request) -> Response:
        """Accept an invitation."""
        data = serializers.InvitationAcceptSerializer(data=request.data)
        data.is_valid(raise_exception=True)
        result = services.accept_invitation(
            user=request_user(request), token=data.validated_data["token"]
        )
        return _workspace_response(
            str(result.membership.workspace.slug),
            request,
            HTTPStatus.CREATED if result.created else HTTPStatus.OK,
        )
