"""Read-only queries of the workspaces app.

Every query is scoped to the caller: a workspace the caller is not a member
of looks exactly like one that does not exist (``DomainNotFound``).
"""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING

from django.db.models import F, QuerySet
from django.utils import timezone

from apps.workspaces.models import SLUG_MAX_LENGTH, Invitation, Membership, Workspace
from common.exceptions import DomainNotFound

if TYPE_CHECKING:
    from apps.accounts.models import User


def workspaces_of(user: User) -> QuerySet[Workspace]:
    """Workspaces the user is a member of, each annotated with the user's ``role``."""
    return Workspace.objects.filter(memberships__user=user).annotate(role=F("memberships__role"))


def get_workspace_for_member(slug: str, user: User) -> Workspace:
    """Return the workspace with this slug, annotated with ``role``, or raise 404."""
    if len(slug) > SLUG_MAX_LENGTH:
        raise DomainNotFound
    workspace = workspaces_of(user).filter(slug=slug).first()
    if workspace is None:
        raise DomainNotFound
    return workspace


def get_membership(slug: str, user: User) -> Membership:
    """Return the caller's membership (with its workspace) in ``slug`` or raise 404."""
    if len(slug) > SLUG_MAX_LENGTH:
        raise DomainNotFound
    membership = (
        Membership.objects.select_related("workspace")
        .filter(workspace__slug=slug, user=user)
        .first()
    )
    if membership is None:
        raise DomainNotFound
    return membership


def members_of(workspace_id: uuid.UUID) -> QuerySet[Membership]:
    """Memberships of a workspace with their users."""
    return Membership.objects.filter(workspace_id=workspace_id).select_related("user")


def get_member(workspace_id: uuid.UUID, user_id: uuid.UUID) -> Membership:
    """Return one membership (with its user) of a workspace or raise 404."""
    member = members_of(workspace_id).filter(user_id=user_id).first()
    if member is None:
        raise DomainNotFound
    return member


def pending_invitations_of(workspace_id: uuid.UUID) -> QuerySet[Invitation]:
    """Invitations of a workspace that can still be accepted."""
    return Invitation.objects.filter(
        workspace_id=workspace_id,
        accepted_at__isnull=True,
        revoked_at__isnull=True,
        expires_at__gt=timezone.now(),
    )


def parse_id(value: str) -> uuid.UUID:
    """Parse a path id; anything that is not a UUID is simply not found."""
    try:
        return uuid.UUID(value)
    except ValueError:
        raise DomainNotFound from None
