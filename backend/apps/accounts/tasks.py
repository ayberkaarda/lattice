"""Celery tasks of the accounts app.

Tokens are created inside the tasks, so raw tokens never travel through the
broker or appear in task arguments; they exist only in the sent email. A task
that cannot deliver retries with backoff and issues a fresh token each time
(the previous, undelivered one is revoked).
"""

from __future__ import annotations

import smtplib

import structlog
from django.core.management import call_command
from django.db import transaction
from django.utils import timezone

from apps.accounts import emails, selectors
from apps.accounts.locks import lock_user
from apps.accounts.models import AccountToken, AuthSession, TokenPurpose
from apps.accounts.sessions import delete_expired_sessions
from apps.accounts.tokens import issue_account_token
from common.email import send_plain_email
from common.tasks import background_task

logger = structlog.get_logger("lattice.accounts")

DELIVERY_RETRY = {
    "autoretry_for": (smtplib.SMTPException, OSError),
    "retry_backoff": True,
    "retry_backoff_max": 600,
    "max_retries": 5,
}


@background_task(name="accounts.send_verification_email", **DELIVERY_RETRY)
def send_verification_email(user_id: str) -> None:
    """Issue a verification token and email it, unless already verified."""
    user = selectors.find_active_user(user_id)
    if user is None or user.is_email_verified:
        return
    token = issue_account_token(user, TokenPurpose.VERIFY_EMAIL)
    content = emails.verification_email(user, token)
    send_plain_email(to=user.email, subject=content.subject, body=content.body)


@background_task(name="accounts.send_account_exists_email", **DELIVERY_RETRY)
def send_account_exists_email(user_id: str) -> None:
    """Notify an existing account that its address was used to register again."""
    user = selectors.find_active_user(user_id)
    if user is None:
        return
    content = emails.account_exists_email(user)
    send_plain_email(to=user.email, subject=content.subject, body=content.body)


@background_task(name="accounts.send_password_reset_email", **DELIVERY_RETRY)
def send_password_reset_email(email: str) -> None:
    """Email a reset link if an active account has this address; else do nothing."""
    user = selectors.find_active_user_by_email(email)
    if user is None:
        return
    token = issue_account_token(user, TokenPurpose.RESET_PASSWORD)
    content = emails.password_reset_email(user, token)
    send_plain_email(to=user.email, subject=content.subject, body=content.body)


@background_task(name="accounts.cleanup_expired_credentials")
def cleanup_expired_credentials() -> None:
    """Delete expired account tokens, sessions and simplejwt outstanding tokens.

    Works one user at a time in the global lock order (user, sessions, tokens;
    ``apps.accounts.locks``), so it can never deadlock with a password change or
    reset that holds the same user's rows.
    """
    now = timezone.now()
    owners = set(AuthSession.objects.filter(expires_at__lte=now).values_list("user_id", flat=True))
    owners |= set(
        AccountToken.objects.filter(expires_at__lte=now).values_list("user_id", flat=True)
    )
    tokens = sessions = 0
    for owner_id in sorted(owners):
        with transaction.atomic():
            lock_user(owner_id)
            sessions += delete_expired_sessions(now, user_id=owner_id)
            deleted, _ = AccountToken.objects.filter(user_id=owner_id, expires_at__lte=now).delete()
            tokens += deleted
    call_command("flushexpiredtokens", verbosity=0)
    logger.info("expired_credentials_deleted", account_tokens=tokens, sessions=sessions)
