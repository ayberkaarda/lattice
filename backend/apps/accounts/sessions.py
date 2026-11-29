"""Authentication sessions and JWT issuance.

Every login creates an :class:`AuthSession`, the family of all refresh tokens
that descend from it. Refresh tokens are JWTs carrying the session id
(``sid``) and their own ``jti``; the session row records which ``jti`` is
current. Rotation locks the row, so concurrent refreshes are serialised:

* the current token rotates to a new successor;
* the immediately previous token, inside a 10 s grace window, returns the
  *same* successor again (recovery from a lost response);
* any other token of the family is reuse: the whole family is revoked.

Access tokens also carry ``sid``; :mod:`apps.accounts.authentication` rejects
them as soon as their session is revoked.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, Final

from django.db import transaction
from django.utils import timezone
from rest_framework_simplejwt.exceptions import TokenBackendError
from rest_framework_simplejwt.settings import api_settings
from rest_framework_simplejwt.state import token_backend
from rest_framework_simplejwt.token_blacklist.models import BlacklistedToken, OutstandingToken
from rest_framework_simplejwt.tokens import AccessToken

from apps.accounts.locks import lock_active_sessions, lock_user
from apps.accounts.models import AuthSession, RevokeReason, User
from apps.accounts.signals import sessions_revoked
from common.db import bounded_atomic
from common.exceptions import DomainAuthenticationFailed, Reason

if TYPE_CHECKING:
    from collections.abc import Iterable

GRACE_WINDOW: Final = timedelta(seconds=10)
SESSION_CLAIM: Final = "sid"
REFRESH_TOKEN_TYPE: Final = "refresh"  # noqa: S105 - a JWT type claim


class InvalidRefreshToken(DomainAuthenticationFailed):
    """The refresh token is missing, malformed, expired or its session ended."""

    default_reason = Reason.AUTHENTICATION_FAILED
    default_detail = "The session has ended. Log in again."


class RefreshTokenReused(InvalidRefreshToken):
    """A refresh token of the family was replayed; the family is now revoked."""


@dataclass(frozen=True, slots=True)
class IssuedTokens:
    """Tokens handed to the client after login, refresh or password change."""

    session_id: uuid.UUID
    access: str
    access_expires_at: datetime
    refresh: str
    refresh_expires_at: datetime


@dataclass(frozen=True, slots=True)
class RefreshClaims:
    """Validated claims of a refresh token."""

    session_id: uuid.UUID
    user_id: uuid.UUID
    jti: uuid.UUID


def _epoch(moment: datetime) -> int:
    return int(moment.timestamp())


def _whole_seconds(moment: datetime) -> datetime:
    """JWT times have one-second resolution; keep stored times identical."""
    return moment.replace(microsecond=0)


def _encode_refresh(session: AuthSession) -> str:
    """Encode the current refresh token of ``session``.

    The token is a pure function of the session row, so the grace path can
    return byte-for-byte the same successor without storing it.
    """
    payload: dict[str, Any] = {
        api_settings.TOKEN_TYPE_CLAIM: REFRESH_TOKEN_TYPE,
        "exp": _epoch(session.expires_at),
        "iat": _epoch(session.current_issued_at),
        api_settings.JTI_CLAIM: session.current_jti.hex,
        api_settings.USER_ID_CLAIM: str(session.user_id),
        SESSION_CLAIM: str(session.id),
    }
    return token_backend.encode(payload)


def _issue(session: AuthSession) -> IssuedTokens:
    access = AccessToken()
    access[api_settings.USER_ID_CLAIM] = str(session.user_id)
    access[SESSION_CLAIM] = str(session.id)
    return IssuedTokens(
        session_id=session.id,
        access=str(access),
        access_expires_at=datetime.fromtimestamp(access["exp"], tz=UTC),
        refresh=_encode_refresh(session),
        refresh_expires_at=session.expires_at,
    )


def _outstand(session: AuthSession) -> None:
    """Record the current refresh token for the simplejwt blacklist.

    The token text is not stored: a database reader must not obtain usable
    refresh tokens. Only ``jti`` and the expiry are needed.
    """
    OutstandingToken.objects.create(
        user_id=session.user_id,
        jti=session.current_jti.hex,
        token="",
        created_at=session.current_issued_at,
        expires_at=session.expires_at,
    )


def _blacklist(jtis: Iterable[uuid.UUID]) -> None:
    outstanding = OutstandingToken.objects.filter(jti__in=[jti.hex for jti in jtis])
    BlacklistedToken.objects.bulk_create(
        [BlacklistedToken(token=token) for token in outstanding], ignore_conflicts=True
    )


def _publish_revocation(user_id: uuid.UUID, session_ids: list[uuid.UUID], reason: str) -> None:
    transaction.on_commit(
        lambda: sessions_revoked.send(
            sender=AuthSession, user_id=user_id, session_ids=session_ids, reason=reason
        ),
        robust=True,
    )


def create_session(user: User) -> IssuedTokens:
    """Start a new session for ``user`` (login) and issue its first tokens."""
    now = _whole_seconds(timezone.now())
    # Login and password change call this while holding the user lock. Creating a
    # session cannot join a lock cycle on its own: it locks no existing row, and the
    # user KEY SHARE taken at commit only waits for a user lock holder to finish.
    with bounded_atomic():
        session = AuthSession.objects.create(
            user=user,
            current_jti=uuid.uuid4(),
            current_issued_at=now,
            expires_at=now + api_settings.REFRESH_TOKEN_LIFETIME,
        )
        _outstand(session)
    return _issue(session)


def decode_refresh_token(raw: str | None) -> RefreshClaims:
    """Verify signature, expiry and shape of a refresh token."""
    if not raw:
        raise InvalidRefreshToken(reason=Reason.NOT_AUTHENTICATED)
    try:
        # simplejwt annotates the argument as Token, but it decodes the encoded string.
        payload = token_backend.decode(raw, verify=True)  # type: ignore[arg-type]
        if payload.get(api_settings.TOKEN_TYPE_CLAIM) != REFRESH_TOKEN_TYPE:
            raise InvalidRefreshToken
        return RefreshClaims(
            session_id=uuid.UUID(str(payload[SESSION_CLAIM])),
            user_id=uuid.UUID(str(payload[api_settings.USER_ID_CLAIM])),
            jti=uuid.UUID(str(payload[api_settings.JTI_CLAIM])),
        )
    except TokenBackendError, KeyError, ValueError, TypeError:
        raise InvalidRefreshToken from None


def _revoke(sessions: list[AuthSession], reason: RevokeReason, now: datetime) -> list[uuid.UUID]:
    """Revoke already locked ``sessions`` that are still active."""
    active = [session for session in sessions if session.revoked_at is None]
    if not active:
        return []
    ids = [session.id for session in active]
    AuthSession.objects.filter(id__in=ids).update(revoked_at=now, revoke_reason=reason)
    jtis = [session.current_jti for session in active]
    jtis += [session.previous_jti for session in active if session.previous_jti is not None]
    _blacklist(jtis)
    for session in active:
        session.revoked_at = now
        session.revoke_reason = reason
    _publish_revocation(active[0].user_id, ids, reason)
    return ids


def rotate_session(raw: str | None) -> IssuedTokens:
    """Exchange a refresh token for new tokens, enforcing single use per family."""
    claims = decode_refresh_token(raw)
    reused = False
    with bounded_atomic():
        # Lock order: user, then session (apps.accounts.locks).
        owner = lock_user(claims.user_id)
        session = (
            AuthSession.objects.select_for_update()
            .filter(id=claims.session_id, user_id=claims.user_id)
            .first()
        )
        now = timezone.now()
        if (
            owner is None
            or not owner.is_active
            or session is None
            or session.revoked_at is not None
            or session.expires_at <= now
        ):
            raise InvalidRefreshToken
        if claims.jti == session.current_jti:
            _blacklist([session.current_jti])
            issued_at = _whole_seconds(now)
            session.previous_jti = session.current_jti
            session.previous_valid_until = now + GRACE_WINDOW
            session.current_jti = uuid.uuid4()
            session.current_issued_at = issued_at
            session.expires_at = issued_at + api_settings.REFRESH_TOKEN_LIFETIME
            session.last_refreshed_at = now
            session.save(
                update_fields=[
                    "previous_jti",
                    "previous_valid_until",
                    "current_jti",
                    "current_issued_at",
                    "expires_at",
                    "last_refreshed_at",
                ]
            )
            _outstand(session)
        elif (
            claims.jti != session.previous_jti
            or session.previous_valid_until is None
            or now > session.previous_valid_until
        ):
            # Committed on purpose: the revocation must survive the error below.
            _revoke([session], RevokeReason.REUSE_DETECTED, now)
            reused = True
    if reused:
        raise RefreshTokenReused
    return _issue(session)


def end_session(raw: str | None) -> uuid.UUID | None:
    """Revoke the session a refresh token belongs to (logout).

    Any validly signed token of the family ends it, even an old one; invalid
    tokens are ignored so that logout always succeeds for the client.
    """
    try:
        claims = decode_refresh_token(raw)
    except InvalidRefreshToken:
        return None
    with bounded_atomic():
        lock_user(claims.user_id)
        session = (
            AuthSession.objects.select_for_update()
            .filter(id=claims.session_id, user_id=claims.user_id)
            .first()
        )
        if session is None:
            return None
        _revoke([session], RevokeReason.LOGOUT, timezone.now())
    return session.id


def revoke_user_sessions(user: User, reason: RevokeReason) -> list[uuid.UUID]:
    """Revoke every active session of ``user`` (password reset or change)."""
    with bounded_atomic():
        lock_user(user.pk)
        return _revoke(lock_active_sessions(user), reason, timezone.now())


def delete_expired_sessions(now: datetime, *, user_id: uuid.UUID) -> int:
    """Delete one user's sessions whose refresh tokens can no longer be used.

    The caller holds that user's row lock (``apps.accounts.locks``).
    """
    deleted, _ = AuthSession.objects.filter(user_id=user_id, expires_at__lte=now).delete()
    return deleted
