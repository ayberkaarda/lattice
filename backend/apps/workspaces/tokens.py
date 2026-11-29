"""Invitation tokens: 256 random bits, stored only as a SHA-256 hash.

A token is created by the email task right before delivery, so the raw value
exists only in the sent message (never in the request, the broker or task
arguments). Re-issuing replaces the previous hash, so a retried delivery
invalidates the undelivered link.
"""

from __future__ import annotations

import hashlib
import secrets
from datetime import timedelta
from typing import TYPE_CHECKING

from django.db import models
from django.utils import timezone

from apps.workspaces.models import Invitation
from common.db import bounded_atomic

if TYPE_CHECKING:
    import uuid
    from datetime import datetime

INVITATION_LIFETIME = timedelta(days=7)
TOKEN_BYTES = 32
# token_urlsafe(32) yields 43 characters; anything far longer is not ours.
MAX_RAW_TOKEN_LENGTH = 128


def hash_token(raw: str) -> bytes:
    """Return the stored form of a raw invitation token."""
    return hashlib.sha256(raw.encode()).digest()


def issue_invitation_token(invitation_id: uuid.UUID | str) -> tuple[Invitation, str] | None:
    """Give a pending invitation a fresh token; return it with the raw value.

    Returns ``None`` when the invitation is no longer pending (accepted,
    revoked, expired or deleted).
    """
    raw = secrets.token_urlsafe(TOKEN_BYTES)
    with bounded_atomic():
        invitation = (
            Invitation.objects.select_for_update(of=("self",))
            .select_related("workspace", "invited_by")
            .filter(
                pk=invitation_id,
                accepted_at__isnull=True,
                revoked_at__isnull=True,
                expires_at__gt=timezone.now(),
            )
            .first()
        )
        if invitation is None:
            return None
        invitation.token_hash = hash_token(raw)
        invitation.save(update_fields=["token_hash"])
    return invitation, raw


def delete_stale_invitations(now: datetime) -> int:
    """Delete invitations that can never be accepted any more; return how many.

    Accepted invitations are kept as the record of who invited whom.
    """
    deleted, _ = (
        Invitation.objects.filter(accepted_at__isnull=True)
        .filter(models.Q(expires_at__lte=now) | models.Q(revoked_at__isnull=False))
        .delete()
    )
    return deleted
