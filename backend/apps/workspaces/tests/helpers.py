"""Helpers for the workspace API tests."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, Any

from django.core import mail

from apps.accounts.sessions import create_session
from apps.workspaces.models import Invitation, Membership, Workspace

if TYPE_CHECKING:
    from apps.accounts.models import User

WORKSPACES = "/api/v1/workspaces/"
ACCEPT = "/api/v1/invitations/accept/"
PROBLEM_KEYS = {"type", "title", "status", "detail", "reason", "instance"}
TOKEN_IN_LINK = re.compile(r"/invitations/accept#token=([A-Za-z0-9_-]+)")


def workspace_url(slug: str) -> str:
    """Return the detail URL of a workspace."""
    return f"{WORKSPACES}{slug}/"


def members_url(slug: str) -> str:
    """Return the member list URL of a workspace."""
    return f"{WORKSPACES}{slug}/members/"


def member_url(slug: str, user_id: object) -> str:
    """Return the URL of one member."""
    return f"{WORKSPACES}{slug}/members/{user_id}/"


def transfer_url(slug: str) -> str:
    """Return the ownership transfer URL of a workspace."""
    return f"{WORKSPACES}{slug}/ownership-transfer/"


def invitations_url(slug: str) -> str:
    """Return the invitation list URL of a workspace."""
    return f"{WORKSPACES}{slug}/invitations/"


def invitation_url(slug: str, invitation_id: object) -> str:
    """Return the URL of one invitation."""
    return f"{WORKSPACES}{slug}/invitations/{invitation_id}/"


def auth(user: User) -> dict[str, Any]:
    """Return request kwargs authenticating as ``user`` with a fresh session."""
    return {"HTTP_AUTHORIZATION": f"Bearer {create_session(user).access}"}


def token_from_last_email() -> str:
    """Return the invitation token in the most recent email."""
    match = TOKEN_IN_LINK.search(str(mail.outbox[-1].body))
    assert match is not None
    return match.group(1)


def db_state() -> tuple[list[tuple[Any, ...]], ...]:
    """Every workspace, membership and invitation row, for unchanged-state checks."""
    return (
        sorted(Workspace.objects.values_list("id", "slug", "name", "plan", "created_by_id")),
        sorted(Membership.objects.values_list("id", "workspace_id", "user_id", "role")),
        sorted(
            Invitation.objects.values_list(
                "id", "workspace_id", "email", "role", "token_hash", "accepted_at", "revoked_at"
            )
        ),
    )
