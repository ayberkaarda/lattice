"""Second-round concurrency regressions: hash upgrades and credential cleanup."""

from __future__ import annotations

import threading
import time
from datetime import timedelta
from typing import TYPE_CHECKING, Any

import pytest
import time_machine
from django.contrib.auth.hashers import PBKDF2PasswordHasher, make_password
from django.utils import timezone

from apps.accounts import services, sessions, tasks, tokens
from apps.accounts.models import AuthSession, TokenPurpose, User
from apps.accounts.tests.factories import DEFAULT_PASSWORD, UserFactory
from apps.accounts.tests.test_races import NEW_PASSWORD, SETTLE_SECONDS, Worker

if TYPE_CHECKING:
    from pytest_django.fixtures import Settings

pytestmark = pytest.mark.django_db(transaction=True)


@pytest.fixture(autouse=True)
def _patient_locks(settings: Settings) -> None:
    """These races hold locks on purpose and assert that the other side waits, not gives up."""
    settings.LATTICE_OPERATION_LOCK_TIMEOUT_MS = 15_000
    settings.LATTICE_OPERATION_STATEMENT_TIMEOUT_MS = 20_000


def _legacy_user() -> User:
    """A user whose hash Django wants to upgrade (PBKDF2 while Argon2 is preferred)."""
    return UserFactory.create(password=make_password(DEFAULT_PASSWORD, hasher="pbkdf2_sha256"))


def _log_in(user: User) -> Any:  # noqa: ANN401
    return services.log_in(email=user.email, password=DEFAULT_PASSWORD)


def test_reset_during_login_verification_wins_over_the_hash_upgrade(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = _legacy_user()
    verified = threading.Event()
    resume = threading.Event()
    login_threads: list[threading.Thread] = []
    real_verify = PBKDF2PasswordHasher.verify

    def slow_verify(self: PBKDF2PasswordHasher, password: str, encoded: str) -> bool:
        result = real_verify(self, password, encoded)
        if threading.current_thread() in login_threads:
            verified.set()
            resume.wait(10)
        return result

    monkeypatch.setattr(PBKDF2PasswordHasher, "verify", slow_verify)
    login = Worker(lambda: _log_in(user))
    login_threads.append(login)
    login.start()
    assert verified.wait(10)

    raw = tokens.issue_account_token(user, TokenPurpose.RESET_PASSWORD)
    services.confirm_password_reset(token=raw, new_password=NEW_PASSWORD)
    resume.set()

    with pytest.raises(services.InvalidCredentials):
        login.outcome()
    stored = User.objects.get(pk=user.pk)
    assert stored.check_password(NEW_PASSWORD)
    assert not AuthSession.objects.filter(revoked_at__isnull=True).exists()


def test_hash_upgrade_is_serialised_with_a_concurrent_reset(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = _legacy_user()
    saving = threading.Event()
    resume = threading.Event()
    login_threads: list[threading.Thread] = []
    real_save = User.save

    def slow_save(self: User, *args: Any, **kwargs: Any) -> None:  # noqa: ANN401
        if "password" in (kwargs.get("update_fields") or ()) and (
            threading.current_thread() in login_threads
        ):
            saving.set()
            resume.wait(10)
        real_save(self, *args, **kwargs)

    monkeypatch.setattr(User, "save", slow_save)
    login = Worker(lambda: _log_in(user))
    login_threads.append(login)
    login.start()
    assert saving.wait(10)

    raw = tokens.issue_account_token(user, TokenPurpose.RESET_PASSWORD)
    reset = Worker(lambda: services.confirm_password_reset(token=raw, new_password=NEW_PASSWORD))
    reset.start()
    time.sleep(SETTLE_SECONDS)
    resume.set()
    reset.outcome()
    login.join(30)

    stored = User.objects.get(pk=user.pk)
    assert stored.check_password(NEW_PASSWORD)
    assert not stored.check_password(DEFAULT_PASSWORD)
    assert not AuthSession.objects.filter(revoked_at__isnull=True).exists()


def test_login_upgrades_legacy_hashes_under_the_lock() -> None:
    user = _legacy_user()

    _log_in(user)

    stored = User.objects.get(pk=user.pk)
    assert stored.password.startswith("argon2")
    assert stored.check_password(DEFAULT_PASSWORD)


def test_cleanup_and_password_change_do_not_deadlock(monkeypatch: pytest.MonkeyPatch) -> None:
    user = UserFactory.create()
    past = timezone.now() - timedelta(days=15)
    with time_machine.travel(past):
        sessions.create_session(user)  # expired, never revoked
        tokens.issue_account_token(user, TokenPurpose.RESET_PASSWORD)  # expired, still open
    holding = threading.Event()
    resume = threading.Event()
    recovery_threads: list[threading.Thread] = []
    real_revoke = sessions.revoke_user_sessions

    def revoke_then_pause(*args: Any, **kwargs: Any) -> Any:  # noqa: ANN401
        revoked = real_revoke(*args, **kwargs)
        if threading.current_thread() in recovery_threads:
            holding.set()
            resume.wait(10)
        return revoked

    monkeypatch.setattr(sessions, "revoke_user_sessions", revoke_then_pause)
    recovery = Worker(
        lambda: services.change_password(
            user=User.objects.get(pk=user.pk),
            current_password=DEFAULT_PASSWORD,
            new_password=NEW_PASSWORD,
        )
    )
    recovery_threads.append(recovery)
    recovery.start()
    assert holding.wait(10)

    cleanup = Worker(tasks.cleanup_expired_credentials)
    cleanup.start()
    time.sleep(SETTLE_SECONDS)
    resume.set()

    recovery.outcome()
    cleanup.outcome()
    assert User.objects.get(pk=user.pk).check_password(NEW_PASSWORD)
    assert not AuthSession.objects.filter(expires_at__lte=timezone.now()).exists()
