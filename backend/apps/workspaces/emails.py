"""Content of the invitation email.

The link points at the web app and carries the token in the URL fragment
(``#token=...``), which browsers never send to a server, so the token stays
out of access logs and ``Referer`` headers. The subject contains no
user-supplied text.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from django.conf import settings

from apps.accounts.emails import EmailContent

if TYPE_CHECKING:
    from apps.workspaces.models import Invitation

ACCEPT_INVITATION_PATH = "/invitations/accept"


def invitation_link(token: str) -> str:
    """Return the frontend accept link for a raw token."""
    return f"{settings.LATTICE_FRONTEND_URL.rstrip('/')}{ACCEPT_INVITATION_PATH}#token={token}"


def invitation_email(invitation: Invitation, token: str) -> EmailContent:
    """Invite the recipient to join a workspace."""
    role = invitation.get_role_display().lower()
    return EmailContent(
        subject="You have been invited to a Lattice workspace",
        body=(
            "Hello,\n\n"
            f"{invitation.invited_by.display_name} invited you to join the workspace "
            f'"{invitation.workspace.name}" on Lattice as {role}.\n\n'
            "Log in, or create an account, with this email address and open this link "
            "within 7 days to accept:\n\n"
            f"{invitation_link(token)}\n\n"
            "If you did not expect this invitation, ignore this message.\n"
        ),
    )
