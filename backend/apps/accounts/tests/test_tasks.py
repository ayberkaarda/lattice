from __future__ import annotations

import smtplib
from datetime import timedelta
from typing import TYPE_CHECKING

import pytest
import time_machine
from django.conf import settings
from django.core import mail
from django.utils import timezone
from rest_framework_simplejwt.token_blacklist.models import OutstandingToken

from apps.accounts import tasks
from apps.accounts.models import AccountToken, AuthSession, TokenPurpose
from apps.accounts.sessions import create_session
from apps.accounts.tests.factories import UserFactory
from apps.accounts.tokens import issue_account_token
from config.celery import app

if TYPE_CHECKING:
    from apps.accounts.models import User

pytestmark = pytest.mark.django_db


def test_tasks_are_registered_under_stable_names() -> None:
    app.loader.import_default_modules()

    assert {
        "accounts.send_verification_email",
        "accounts.send_account_exists_email",
        "accounts.send_password_reset_email",
        "accounts.cleanup_expired_credentials",
    } <= set(app.tasks)


def test_beat_schedules_hourly_cleanup() -> None:
    entry = settings.CELERY_BEAT_SCHEDULE["accounts-cleanup-expired-credentials"]

    assert entry == {"task": "accounts.cleanup_expired_credentials", "schedule": 3600.0}
    assert app.conf.beat_schedule == settings.CELERY_BEAT_SCHEDULE
    assert app.conf.task_acks_late is True


def test_cleanup_deletes_only_expired_credentials(user: User) -> None:
    with time_machine.travel(timezone.now() - timedelta(days=15)):
        create_session(user)
        issue_account_token(user, TokenPurpose.VERIFY_EMAIL)
    live = create_session(user)
    issue_account_token(user, TokenPurpose.RESET_PASSWORD)

    tasks.cleanup_expired_credentials()

    assert list(AuthSession.objects.values_list("id", flat=True)) == [live.session_id]
    assert list(AccountToken.objects.values_list("purpose", flat=True)) == [
        TokenPurpose.RESET_PASSWORD
    ]
    assert OutstandingToken.objects.count() == 1


def test_email_tasks_skip_missing_or_inactive_users() -> None:
    inactive = UserFactory.create(is_active=False, is_email_verified=False)
    unknown = "0199c3a0-0000-7000-8000-000000000000"

    tasks.send_verification_email(str(inactive.id))
    tasks.send_verification_email(unknown)
    tasks.send_account_exists_email(unknown)
    tasks.send_password_reset_email("nobody@example.com")

    assert mail.outbox == []
    assert not AccountToken.objects.exists()


def test_verification_email_skips_verified_users(user: User) -> None:
    tasks.send_verification_email(str(user.id))

    assert mail.outbox == []


def test_delivery_failures_raise_for_retry(user: User, monkeypatch: pytest.MonkeyPatch) -> None:
    def fail(*_args: object, **_kwargs: object) -> None:
        raise smtplib.SMTPServerDisconnected

    monkeypatch.setattr("apps.accounts.tasks.send_plain_email", fail)

    with pytest.raises(smtplib.SMTPServerDisconnected):
        tasks.send_password_reset_email(user.email)
    assert tasks.send_password_reset_email.autoretry_for == (smtplib.SMTPException, OSError)  # type: ignore[attr-defined]


def test_emails_use_the_configured_sender(user: User) -> None:
    tasks.send_account_exists_email(str(user.id))

    (message,) = mail.outbox
    assert message.from_email == settings.DEFAULT_FROM_EMAIL
    assert message.to == [user.email]
