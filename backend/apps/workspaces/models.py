"""Workspace models: workspaces, memberships with roles, and invitations.

There is no owner column: ownership is the set of memberships with role
``owner``, and every workspace keeps at least one. The service layer enforces
that under a lock on the workspace row; a deferred constraint trigger (see
migration ``0002``) rejects any commit that would leave a workspace without
an owner. Another trigger keeps the slug immutable.
"""

from __future__ import annotations

import uuid
from typing import ClassVar

from django.conf import settings
from django.db import models
from django.db.models.functions import Length
from django.db.models.lookups import Exact, Range
from django.utils import timezone

from common.fields import CIEmailField, CITextField

NAME_MAX_LENGTH = 100
SLUG_MAX_LENGTH = 60
SLUG_MIN_LENGTH = 3
SLUG_PATTERN = r"^[a-z0-9]+(-[a-z0-9]+)*$"
TOKEN_HASH_BYTES = 32


class Plan(models.TextChoices):
    """Billing plan of a workspace."""

    FREE = "free", "Free"
    TEAM = "team", "Team"


class Role(models.TextChoices):
    """Role of a member inside a workspace."""

    OWNER = "owner", "Owner"
    EDITOR = "editor", "Editor"
    VIEWER = "viewer", "Viewer"


class InvitationRole(models.TextChoices):
    """Roles an invitation can grant. Owners are appointed by an owner after joining."""

    EDITOR = Role.EDITOR.value, Role.EDITOR.label
    VIEWER = Role.VIEWER.value, Role.VIEWER.label


class Workspace(models.Model):
    """A tenant: members, invitations and (later) maps belong to one workspace."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid7, editable=False)
    slug = CITextField(unique=True, editable=False)
    name = models.CharField(max_length=NAME_MAX_LENGTH)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="+"
    )
    plan = models.CharField(max_length=16, choices=Plan.choices, default=Plan.FREE)
    created_at = models.DateTimeField(default=timezone.now, editable=False)

    class Meta:
        db_table = "workspaces_workspace"
        constraints: ClassVar[list[models.BaseConstraint]] = [
            models.CheckConstraint(
                condition=models.Q(slug__regex=SLUG_PATTERN),
                name="workspaces_workspace_slug_format",
            ),
            models.CheckConstraint(
                condition=Range(Length("slug"), (SLUG_MIN_LENGTH, SLUG_MAX_LENGTH)),
                name="workspaces_workspace_slug_length",
            ),
            models.CheckConstraint(
                condition=models.Q(name__regex=r"\S"),
                name="workspaces_workspace_name_not_blank",
            ),
            models.CheckConstraint(
                condition=models.Q(plan__in=Plan.values),
                name="workspaces_workspace_plan_valid",
            ),
        ]

    def __str__(self) -> str:
        """Return the slug."""
        return str(self.slug)


class Membership(models.Model):
    """A user's role in a workspace; one row per (workspace, user)."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid7, editable=False)
    workspace = models.ForeignKey(Workspace, on_delete=models.CASCADE, related_name="memberships")
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="memberships"
    )
    role = models.CharField(max_length=16, choices=Role.choices)
    invited_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="+",
    )
    joined_at = models.DateTimeField(default=timezone.now, editable=False)

    class Meta:
        db_table = "workspaces_membership"
        indexes: ClassVar[list[models.Index]] = [
            models.Index(fields=["user"], name="workspaces_membership_user"),
            models.Index(
                fields=["workspace"],
                condition=models.Q(role="owner"),
                name="workspaces_membership_owners",
            ),
        ]
        constraints: ClassVar[list[models.BaseConstraint]] = [
            models.UniqueConstraint(
                fields=["workspace", "user"], name="workspaces_membership_unique_user"
            ),
            models.CheckConstraint(
                condition=models.Q(role__in=Role.values),
                name="workspaces_membership_role_valid",
            ),
        ]

    def __str__(self) -> str:
        """Return the role and ids."""
        return f"{self.role}:{self.workspace_id}:{self.user_id}"


class Invitation(models.Model):
    """An emailed, single-use offer to join a workspace with a role.

    The token is bound to the workspace, the email address and the role, and
    only its SHA-256 hash is stored. ``token_hash`` is empty until the email
    task issues the token, so a token exists only in the delivered message.
    An invitation is pending while it is neither accepted nor revoked and has
    not expired.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid7, editable=False)
    workspace = models.ForeignKey(Workspace, on_delete=models.CASCADE, related_name="invitations")
    email = CIEmailField()
    role = models.CharField(max_length=16, choices=InvitationRole.choices)
    token_hash = models.BinaryField(max_length=TOKEN_HASH_BYTES, unique=True, null=True)
    invited_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="+"
    )
    created_at = models.DateTimeField(default=timezone.now, editable=False)
    expires_at = models.DateTimeField()
    accepted_at = models.DateTimeField(null=True, blank=True)
    accepted_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="+",
    )
    revoked_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "workspaces_invitation"
        indexes: ClassVar[list[models.Index]] = [
            models.Index(fields=["expires_at"], name="workspaces_invitation_expires"),
        ]
        constraints: ClassVar[list[models.BaseConstraint]] = [
            models.UniqueConstraint(
                fields=["workspace", "email"],
                condition=models.Q(accepted_at__isnull=True, revoked_at__isnull=True),
                name="workspaces_invitation_one_open_per_email",
            ),
            models.CheckConstraint(
                condition=models.Q(role__in=InvitationRole.values),
                name="workspaces_invitation_role_valid",
            ),
            models.CheckConstraint(
                condition=models.Q(token_hash__isnull=True)
                | models.Q(Exact(Length("token_hash"), TOKEN_HASH_BYTES)),
                name="workspaces_invitation_hash_length",
            ),
            models.CheckConstraint(
                condition=models.Q(expires_at__gt=models.F("created_at")),
                name="workspaces_invitation_expires_after_creation",
            ),
            models.CheckConstraint(
                condition=models.Q(accepted_at__isnull=True, accepted_by__isnull=True)
                | models.Q(accepted_at__isnull=False, accepted_by__isnull=False),
                name="workspaces_invitation_accepted_pair",
            ),
            models.CheckConstraint(
                condition=models.Q(accepted_at__isnull=True) | models.Q(revoked_at__isnull=True),
                name="workspaces_invitation_accepted_or_revoked",
            ),
        ]

    def __str__(self) -> str:
        """Return the workspace and id, never the token."""
        return f"invitation:{self.workspace_id}:{self.id}"
