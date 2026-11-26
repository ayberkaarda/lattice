"""Bearer authentication bound to a live :class:`AuthSession`.

A valid access-token signature is not enough: the session the token was
issued under must still be active and its user active, so logout, refresh
reuse, password reset and password change take effect on the next request.
"""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING, Any

from rest_framework.exceptions import AuthenticationFailed, NotAuthenticated
from rest_framework_simplejwt.authentication import JWTAuthentication
from rest_framework_simplejwt.settings import api_settings

from apps.accounts.models import User
from apps.accounts.selectors import find_live_session
from apps.accounts.sessions import SESSION_CLAIM

if TYPE_CHECKING:
    from rest_framework.request import Request
    from rest_framework_simplejwt.tokens import Token


class SessionJWTAuthentication(JWTAuthentication):
    """``Authorization: Bearer <access token>`` checked against its session."""

    def get_user(self, validated_token: Token) -> User:  # type: ignore[override]
        """Return the session's user or reject the token."""
        try:
            session_id = uuid.UUID(str(validated_token[SESSION_CLAIM]))
            user_id = uuid.UUID(str(validated_token[api_settings.USER_ID_CLAIM]))
        except KeyError, ValueError:
            raise AuthenticationFailed(code="token_not_valid") from None
        session = find_live_session(session_id, user_id)
        if session is None:
            raise AuthenticationFailed(code="session_revoked")
        return session.user


def request_user(request: Request) -> User:
    """Return the authenticated :class:`User` of a request or raise ``NotAuthenticated``."""
    user = request.user
    if not isinstance(user, User):
        raise NotAuthenticated
    return user


def request_session_id(request: Request) -> uuid.UUID:
    """Return the ``AuthSession`` id of an authenticated request."""
    token: Any = request.auth
    if token is None:
        raise NotAuthenticated
    return uuid.UUID(str(token[SESSION_CLAIM]))
