"""Celery tasks of the workspaces app.

The invitation token is created inside the task, so a raw token never travels
through the broker or appears in task arguments; it exists only in the email.
A failed delivery retries with backoff and issues a fresh token each time.
"""

from __future__ import annotations

import structlog
from django.utils import timezone

from apps.accounts.tasks import DELIVERY_RETRY
from apps.workspaces import emails
from apps.workspaces.tokens import delete_stale_invitations, issue_invitation_token
from common.email import send_plain_email
from common.tasks import background_task

logger = structlog.get_logger("lattice.workspaces")


@background_task(name="workspaces.send_invitation_email", **DELIVERY_RETRY)
def send_invitation_email(invitation_id: str) -> None:
    """Issue the token of a pending invitation and email it; skip it otherwise."""
    issued = issue_invitation_token(invitation_id)
    if issued is None:
        return
    invitation, token = issued
    content = emails.invitation_email(invitation, token)
    send_plain_email(to=invitation.email, subject=content.subject, body=content.body)


@background_task(name="workspaces.cleanup_stale_invitations")
def cleanup_stale_invitations() -> None:
    """Delete expired and revoked invitations."""
    deleted = delete_stale_invitations(timezone.now())
    logger.info("stale_invitations_deleted", invitations=deleted)
