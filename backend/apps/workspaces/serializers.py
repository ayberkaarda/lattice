"""Request and response shapes of the workspace API (I/O only).

Input serializers declare exactly the writable fields; anything else in a
request body is ignored. Output serializers never expose token hashes.
"""

from __future__ import annotations

from typing import Any

from rest_framework import serializers

from apps.accounts.serializers import EMAIL_MAX_LENGTH, TOKEN_MAX_LENGTH, clean_display_name
from apps.workspaces.models import (
    NAME_MAX_LENGTH,
    Invitation,
    InvitationRole,
    Membership,
    Role,
    Workspace,
)
from common.serializer_fields import StrictCharField, StrictEmailField


def clean_name(value: str) -> str:
    """Reject control and format characters in a workspace name."""
    try:
        return clean_display_name(value)
    except serializers.ValidationError:
        msg = "The name contains unsupported characters."
        raise serializers.ValidationError(msg) from None


class WorkspaceSerializer(serializers.ModelSerializer[Workspace]):
    """A workspace as seen by one of its members."""

    role = serializers.ChoiceField(
        choices=Role.choices, read_only=True, help_text="The caller's role in this workspace."
    )
    created_by = serializers.UUIDField(source="created_by_id", read_only=True)

    class Meta:
        model = Workspace
        fields = ("id", "slug", "name", "plan", "role", "created_by", "created_at")
        read_only_fields = fields


class WorkspaceWriteSerializer(serializers.Serializer[Any]):
    """Writable workspace fields: ``name`` only (the slug is generated and immutable)."""

    name = StrictCharField(max_length=NAME_MAX_LENGTH)

    def validate_name(self, value: str) -> str:
        """Reject control characters."""
        return clean_name(value)


class MemberSerializer(serializers.ModelSerializer[Membership]):
    """A member of a workspace."""

    user_id = serializers.UUIDField(read_only=True)
    email = serializers.EmailField(source="user.email", read_only=True)
    display_name = serializers.CharField(source="user.display_name", read_only=True)
    avatar_url = serializers.CharField(source="user.avatar_url", read_only=True, allow_null=True)
    invited_by = serializers.UUIDField(source="invited_by_id", read_only=True, allow_null=True)

    class Meta:
        model = Membership
        fields = (
            "user_id",
            "email",
            "display_name",
            "avatar_url",
            "role",
            "invited_by",
            "joined_at",
        )
        read_only_fields = fields


class MemberRoleSerializer(serializers.Serializer[Any]):
    """Writable member field: ``role`` only."""

    role = serializers.ChoiceField(choices=Role.choices)


class OwnershipTransferSerializer(serializers.Serializer[Any]):
    """Who becomes an owner, and the role the caller keeps: editor or viewer, never owner."""

    user_id = serializers.UUIDField(help_text="The member who becomes an owner.")
    own_role = serializers.ChoiceField(
        choices=InvitationRole.choices,
        default=InvitationRole.EDITOR,
        help_text="The caller's role after the transfer.",
    )


class OwnershipTransferResultSerializer(serializers.Serializer[Any]):
    """Both memberships after an ownership transfer."""

    owner = MemberSerializer(read_only=True)
    previous_owner = MemberSerializer(read_only=True)


class InvitationSerializer(serializers.ModelSerializer[Invitation]):
    """A pending invitation (the token is never returned)."""

    invited_by = serializers.UUIDField(source="invited_by_id", read_only=True)

    class Meta:
        model = Invitation
        fields = ("id", "email", "role", "invited_by", "created_at", "expires_at")
        read_only_fields = fields


class InvitationCreateSerializer(serializers.Serializer[Any]):
    """Who to invite and with which role."""

    email = StrictEmailField(max_length=EMAIL_MAX_LENGTH)
    role = serializers.ChoiceField(choices=InvitationRole.choices)


class InvitationAcceptSerializer(serializers.Serializer[Any]):
    """The token from the invitation link."""

    token = StrictCharField(max_length=TOKEN_MAX_LENGTH, trim_whitespace=True)
