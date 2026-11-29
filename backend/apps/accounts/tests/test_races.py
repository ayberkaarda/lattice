"""Concurrency regressions: each test runs real transactions on separate connections."""

from __future__ import annotations

import contextlib
import functools
import threading
import time
from typing import TYPE_CHECKING, Any

import pytest
from django.db import connection
from rest_framework.test import APIClient

from apps.accounts import services, sessions, tokens
from apps.accounts.models import AccountToken, AuthSession, TokenPurpose, User
from apps.accounts.tests.factories import DEFAULT_PASSWORD, UserFactory
from apps.accounts.tests.helpers import LOGIN

if TYPE_CHECKING:
    from collections.abc import Callable

    from pytest_django.fixtures import Settings

pytestmark = pytest.mark.django_db(transaction=True)


@pytest.fixture(autouse=True)
def _patient_locks(settings: Settings) -> None:
    """These races hold locks on purpose and assert that the other side waits, not gives up."""
    settings.LATTICE_OPERATION_LOCK_TIMEOUT_MS = 15_000
    settings.LATTICE_OPERATION_STATEMENT_TIMEOUT_MS = 20_000


NEW_PASSWORD = "a completely different passphrase"
# Long enough for a blocked lock wait to be observable, short enough for CI.
SETTLE_SECONDS = 0.5


class Worker(threading.Thread):
    """Run ``target`` on its own database connection and keep its outcome."""

    def __init__(self, target: Callable[[], Any]) -> None:
        super().__init__(daemon=True)
        self._target_fn = target
        self.result: Any = None
        self.error: BaseException | None = None

    def run(self) -> None:
        try:
            self.result = self._target_fn()
        except BaseException as error:  # noqa: BLE001 - reported to the test thread
            self.error = error
        finally:
            connection.close()

    def outcome(self, timeout: float = 30) -> Any:  # noqa: ANN401
        self.join(timeout)
        assert not self.is_alive(), "worker did not finish (lock wait or deadlock)"
        if self.error is not None:
            raise self.error
        return self.result


def _open_tokens(user: User, purpose: TokenPurpose) -> int:
    return AccountToken.objects.filter(
        user=user, purpose=purpose, used_at__isnull=True, revoked_at__isnull=True
    ).count()


# ---------------------------------------------------------------- item 1


def test_login_paused_after_authentication_cannot_outlive_a_password_reset(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = UserFactory.create()
    authenticated = threading.Event()
    resume = threading.Event()
    real_authenticate = services._verify_credentials  # noqa: SLF001

    def slow_authenticate(*args: Any, **kwargs: Any) -> Any:  # noqa: ANN401
        found = real_authenticate(*args, **kwargs)
        authenticated.set()
        resume.wait(10)
        return found

    monkeypatch.setattr("apps.accounts.services._verify_credentials", slow_authenticate)
    login = Worker(lambda: services.log_in(email=user.email, password=DEFAULT_PASSWORD))
    login.start()
    assert authenticated.wait(10)

    raw = tokens.issue_account_token(user, TokenPurpose.RESET_PASSWORD)
    services.confirm_password_reset(token=raw, new_password=NEW_PASSWORD)
    resume.set()

    with pytest.raises(services.InvalidCredentials):
        login.outcome()
    assert not AuthSession.objects.filter(revoked_at__isnull=True).exists()


def test_login_racing_a_password_change_never_leaves_a_live_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = UserFactory.create()
    authenticated = threading.Event()
    resume = threading.Event()
    real_authenticate = services._verify_credentials  # noqa: SLF001

    def slow_authenticate(*args: Any, **kwargs: Any) -> Any:  # noqa: ANN401
        found = real_authenticate(*args, **kwargs)
        authenticated.set()
        resume.wait(10)
        return found

    monkeypatch.setattr("apps.accounts.services._verify_credentials", slow_authenticate)
    login = Worker(lambda: services.log_in(email=user.email, password=DEFAULT_PASSWORD))
    login.start()
    assert authenticated.wait(10)
    monkeypatch.setattr("apps.accounts.services._verify_credentials", real_authenticate)

    services.change_password(
        user=User.objects.get(pk=user.pk),
        current_password=DEFAULT_PASSWORD,
        new_password=NEW_PASSWORD,
    )
    resume.set()

    with pytest.raises(services.InvalidCredentials):
        login.outcome()
    # Only the session the password change created for its caller survives.
    assert AuthSession.objects.filter(revoked_at__isnull=True).count() == 1


# ---------------------------------------------------------------- item 4


def _pause_after_revocation(
    monkeypatch: pytest.MonkeyPatch, *, pause: Callable[[], None], only: Callable[[], bool]
) -> None:
    real_revoke = tokens.revoke_account_tokens

    def revoke_then_pause(*args: Any, **kwargs: Any) -> int:  # noqa: ANN401
        revoked = real_revoke(*args, **kwargs)
        if only():
            pause()
        return revoked

    monkeypatch.setattr(tokens, "revoke_account_tokens", revoke_then_pause)


def test_concurrent_issuance_leaves_exactly_one_usable_token(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = UserFactory.create()
    barrier = threading.Barrier(2)

    def meet() -> None:
        # Without serialisation both issuers meet here after revoking nothing.
        with contextlib.suppress(threading.BrokenBarrierError):
            barrier.wait(timeout=2)

    _pause_after_revocation(monkeypatch, pause=meet, only=lambda: True)
    issuers = [
        Worker(lambda: tokens.issue_account_token(user, TokenPurpose.RESET_PASSWORD))
        for _ in range(2)
    ]
    for issuer in issuers:
        issuer.start()
    raws = [issuer.outcome() for issuer in issuers]

    assert len(set(raws)) == 2
    assert _open_tokens(user, TokenPurpose.RESET_PASSWORD) == 1


def test_issuance_racing_a_password_change_leaves_no_reset_token(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = UserFactory.create()
    revoked = threading.Event()
    resume = threading.Event()
    issuer_thread: list[threading.Thread] = []

    def hold() -> None:
        revoked.set()
        resume.wait(10)

    _pause_after_revocation(
        monkeypatch, pause=hold, only=lambda: threading.current_thread() in issuer_thread
    )
    issuer = Worker(lambda: tokens.issue_account_token(user, TokenPurpose.RESET_PASSWORD))
    issuer_thread.append(issuer)
    issuer.start()
    assert revoked.wait(10)

    changer = Worker(
        lambda: services.change_password(
            user=User.objects.get(pk=user.pk),
            current_password=DEFAULT_PASSWORD,
            new_password=NEW_PASSWORD,
        )
    )
    changer.start()
    time.sleep(SETTLE_SECONDS)
    resume.set()
    issuer.outcome()
    changer.outcome()

    # The change committed after the token, so it must have revoked it.
    assert _open_tokens(user, TokenPurpose.RESET_PASSWORD) == 0


# ---------------------------------------------------------------- item 5


def test_refresh_and_password_change_do_not_deadlock(monkeypatch: pytest.MonkeyPatch) -> None:
    user = UserFactory.create()
    refresh_token = sessions.create_session(user).refresh
    locked = threading.Event()
    resume = threading.Event()
    real_outstand = sessions._outstand  # noqa: SLF001

    def outstand_then_pause(session: AuthSession) -> None:
        real_outstand(session)
        locked.set()
        resume.wait(10)

    monkeypatch.setattr(sessions, "_outstand", outstand_then_pause)
    refresher = Worker(lambda: sessions.rotate_session(refresh_token))
    refresher.start()
    assert locked.wait(10)
    monkeypatch.setattr(sessions, "_outstand", real_outstand)

    changer = Worker(
        lambda: services.change_password(
            user=User.objects.get(pk=user.pk),
            current_password=DEFAULT_PASSWORD,
            new_password=NEW_PASSWORD,
        )
    )
    changer.start()
    time.sleep(SETTLE_SECONDS)
    resume.set()

    refresher.outcome()
    changer.outcome()
    stored = User.objects.get(pk=user.pk)
    assert stored.check_password(NEW_PASSWORD)
    assert AuthSession.objects.filter(revoked_at__isnull=True).count() == 1


# ---------------------------------------------------------------- item 6


def test_parallel_logins_cannot_exceed_the_last_quota_slot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = UserFactory.create()
    for _ in range(4):
        response = APIClient().post(
            LOGIN, {"email": user.email, "password": "wrong password!"}, REMOTE_ADDR="10.9.0.1"
        )
        assert response.status_code == 401
    calls: list[int] = []
    real_log_in = services.log_in

    def counting_log_in(**kwargs: Any) -> Any:  # noqa: ANN401
        calls.append(1)
        return real_log_in(**kwargs)

    monkeypatch.setattr(services, "log_in", counting_log_in)
    barrier = threading.Barrier(8)

    def attempt(index: int) -> int:
        client = APIClient()
        barrier.wait(timeout=10)
        response = client.post(
            LOGIN,
            {"email": user.email, "password": "wrong password!"},
            REMOTE_ADDR=f"10.9.1.{index}",
        )
        return int(response.status_code)

    workers = [Worker(functools.partial(attempt, index)) for index in range(8)]
    for worker in workers:
        worker.start()
    statuses = sorted(worker.outcome() for worker in workers)

    assert statuses == [401] + [429] * 7
    assert len(calls) == 1
