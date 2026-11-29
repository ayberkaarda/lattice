"""Authentication endpoints under ``/api/v1/auth/`` (thin; logic lives in services)."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, Any

from django.utils.cache import patch_cache_control
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework.permissions import AllowAny, BasePermission, IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts import serializers, services, sessions
from apps.accounts.authentication import request_user
from apps.accounts.cookies import (
    REFRESH_COOKIE_NAME,
    clear_refresh_cookie,
    read_refresh_cookie,
    set_refresh_cookie,
)
from apps.accounts.csrf import CSRF_HEADER, enforce_cookie_csrf
from apps.accounts.throttles import (
    LoginEmailThrottle,
    LoginIPThrottle,
    PasswordChangeThrottle,
    PasswordResetEmailThrottle,
    PasswordResetIPThrottle,
    RegisterThrottle,
    TokenConfirmThrottle,
    VerificationResendThrottle,
)
from common.exceptions import DomainError, DomainServiceUnavailable, problem_response
from common.openapi import DetailSerializer, problems

if TYPE_CHECKING:
    from collections.abc import Sequence

    from rest_framework.authentication import BaseAuthentication
    from rest_framework.request import Request
    from rest_framework.throttling import BaseThrottle

    from apps.accounts.sessions import IssuedTokens

TAGS = ["auth"]
ACCEPTED_REGISTRATION = "If the address can be used, we have sent an email with the next steps."
ACCEPTED_RESET = "If an account uses this address, we have sent a password reset link."
ACCEPTED_RESEND = "If the address still needs confirmation, we have sent a new link."

CSRF_PARAMETERS = [
    OpenApiParameter(
        CSRF_HEADER,
        str,
        OpenApiParameter.HEADER,
        required=True,
        enum=["1"],
        description="Must be 1. The Origin header must also be an allowed origin.",
    ),
    OpenApiParameter(
        REFRESH_COOKIE_NAME,
        str,
        OpenApiParameter.COOKIE,
        required=False,
        description=(
            "Refresh token (host-only, Path=/) set by login, refresh and password change."
        ),
    ),
]


class AuthView(APIView):
    """Base view: responses carrying credentials are never cached."""

    authentication_classes: Sequence[type[BaseAuthentication]] = ()
    permission_classes: Sequence[type[BasePermission]] = (AllowAny,)
    throttle_classes: Sequence[type[BaseThrottle]] = ()

    def finalize_response(
        self,
        request: Request,
        response: Response,
        *args: Any,  # noqa: ANN401
        **kwargs: Any,  # noqa: ANN401
    ) -> Response:
        """Add ``Cache-Control: no-store``."""
        response = super().finalize_response(request, response, *args, **kwargs)
        patch_cache_control(response, no_store=True, private=True)
        return response


class AuthenticatedAuthView(AuthView):
    """Base view for endpoints that need a bearer access token."""

    authentication_classes = APIView.authentication_classes
    permission_classes = (IsAuthenticated,)


def _token_response(issued: IssuedTokens, body: dict[str, Any]) -> Response:
    response = Response(
        {**body, "access": issued.access, "access_expires_at": issued.access_expires_at}
    )
    set_refresh_cookie(response, issued.refresh, issued.refresh_expires_at)
    return response


def _accepted(detail: str) -> Response:
    return Response({"detail": detail}, status=HTTPStatus.ACCEPTED)


class RegisterView(AuthView):
    """Create an account."""

    throttle_classes = (RegisterThrottle,)

    @extend_schema(
        tags=TAGS,
        operation_id="auth_register",
        request=serializers.RegisterSerializer,
        responses={202: DetailSerializer, **problems(400, 415, 422, 429, 503)},
        description=(
            "Always answers 202 with the same body, whether or not the address already "
            "has an account. A new account starts unverified and receives a verification "
            "email; the owner of an existing account is notified instead."
        ),
    )
    def post(self, request: Request) -> Response:
        """Register."""
        data = serializers.RegisterSerializer(data=request.data)
        data.is_valid(raise_exception=True)
        services.register_user(**data.validated_data)
        return _accepted(ACCEPTED_REGISTRATION)


class VerifyEmailView(AuthView):
    """Confirm an email address with the token from the verification link."""

    throttle_classes = (TokenConfirmThrottle,)

    @extend_schema(
        tags=TAGS,
        operation_id="auth_verify_email",
        request=serializers.TokenSerializer,
        responses={200: serializers.UserSerializer, **problems(400, 415, 422, 429, 503)},
    )
    def post(self, request: Request) -> Response:
        """Verify."""
        data = serializers.TokenSerializer(data=request.data)
        data.is_valid(raise_exception=True)
        user = services.verify_email(data.validated_data["token"])
        return Response(serializers.UserSerializer(user).data)


class VerifyEmailResendView(AuthenticatedAuthView):
    """Send a new verification email to the caller."""

    throttle_classes = (VerificationResendThrottle,)

    @extend_schema(
        tags=TAGS,
        operation_id="auth_verify_email_resend",
        request=None,
        responses={202: DetailSerializer, **problems(401, 429)},
    )
    def post(self, request: Request) -> Response:
        """Resend."""
        services.resend_verification(request_user(request))
        return _accepted(ACCEPTED_RESEND)


class LoginView(AuthView):
    """Exchange credentials for an access token and a refresh cookie."""

    throttle_classes = (LoginIPThrottle, LoginEmailThrottle)

    @extend_schema(
        tags=TAGS,
        operation_id="auth_login",
        request=serializers.LoginSerializer,
        responses={
            200: serializers.LoginResponseSerializer,
            **problems(400, 401, 415, 422, 429, 503),
        },
        description="Sets the refresh cookie. Unverified accounts may log in.",
    )
    def post(self, request: Request) -> Response:
        """Log in."""
        data = serializers.LoginSerializer(data=request.data)
        data.is_valid(raise_exception=True)
        user, issued = services.log_in(**data.validated_data)
        return _token_response(issued, {"user": serializers.UserSerializer(user).data})


class RefreshView(AuthView):
    """Rotate the refresh cookie and return a new access token."""

    @extend_schema(
        tags=TAGS,
        operation_id="auth_refresh",
        request=None,
        parameters=CSRF_PARAMETERS,
        responses={200: serializers.AccessTokenSerializer, **problems(401, 403, 503)},
        description=(
            "Cookie-authenticated; requires an allowed Origin and the X-Lattice-CSRF header. "
            "Replaying an older refresh token revokes the whole session. Any 401 clears "
            "the cookie; a busy database (503) keeps it."
        ),
    )
    def post(self, request: Request) -> Response:
        """Refresh."""
        enforce_cookie_csrf(request)
        try:
            issued = sessions.rotate_session(read_refresh_cookie(request))
        except DomainError as error:
            response = problem_response(error, instance=request.path)
            # A busy database (503) is transient: keep the cookie so the client retries.
            if not isinstance(error, DomainServiceUnavailable):
                clear_refresh_cookie(response)
            return response
        return _token_response(issued, {})


class LogoutView(AuthView):
    """End the session of the refresh cookie and clear it."""

    @extend_schema(
        tags=TAGS,
        operation_id="auth_logout",
        request=None,
        parameters=CSRF_PARAMETERS,
        responses={204: None, **problems(403, 503)},
        description=(
            "Cookie-authenticated; clears the cookie once the CSRF check passes and the "
            "session is ended. A busy database (503) keeps the cookie; retry."
        ),
    )
    def post(self, request: Request) -> Response:
        """Log out."""
        enforce_cookie_csrf(request)
        sessions.end_session(read_refresh_cookie(request))
        response = Response(status=HTTPStatus.NO_CONTENT)
        clear_refresh_cookie(response)
        return response


class MeView(AuthenticatedAuthView):
    """The caller's account."""

    @extend_schema(
        tags=TAGS,
        operation_id="auth_me_retrieve",
        responses={200: serializers.UserSerializer, **problems(401)},
    )
    def get(self, request: Request) -> Response:
        """Read the account."""
        return Response(serializers.UserSerializer(request_user(request)).data)

    @extend_schema(
        tags=TAGS,
        operation_id="auth_me_update",
        request=serializers.UserSerializer,
        responses={200: serializers.UserSerializer, **problems(400, 401, 415, 422, 503)},
        description="Writes display_name, avatar_url and preferences only.",
    )
    def patch(self, request: Request) -> Response:
        """Update the profile."""
        user = request_user(request)
        data = serializers.UserSerializer(user, data=request.data, partial=True)
        data.is_valid(raise_exception=True)
        user = services.update_profile(user, dict(data.validated_data))
        return Response(serializers.UserSerializer(user).data)


class PasswordResetRequestView(AuthView):
    """Ask for a password reset email."""

    throttle_classes = (
        PasswordResetIPThrottle,
        PasswordResetEmailThrottle,
    )

    @extend_schema(
        tags=TAGS,
        operation_id="auth_password_reset_request",
        request=serializers.EmailSerializer,
        responses={202: DetailSerializer, **problems(400, 415, 422, 429)},
        description="Always answers 202 with the same body, whether or not an account exists.",
    )
    def post(self, request: Request) -> Response:
        """Request a reset."""
        data = serializers.EmailSerializer(data=request.data)
        data.is_valid(raise_exception=True)
        services.request_password_reset(data.validated_data["email"])
        return _accepted(ACCEPTED_RESET)


class PasswordResetConfirmView(AuthView):
    """Set a new password with the token from the reset link."""

    throttle_classes = (TokenConfirmThrottle,)

    @extend_schema(
        tags=TAGS,
        operation_id="auth_password_reset_confirm",
        request=serializers.PasswordResetConfirmSerializer,
        responses={204: None, **problems(400, 415, 422, 429, 503)},
        description="Ends every session of the account; the user logs in again.",
    )
    def post(self, request: Request) -> Response:
        """Confirm a reset."""
        data = serializers.PasswordResetConfirmSerializer(data=request.data)
        data.is_valid(raise_exception=True)
        services.confirm_password_reset(**data.validated_data)
        return Response(status=HTTPStatus.NO_CONTENT)


class PasswordChangeView(AuthenticatedAuthView):
    """Change the password of the caller."""

    throttle_classes = (PasswordChangeThrottle,)

    @extend_schema(
        tags=TAGS,
        operation_id="auth_password_change",
        request=serializers.PasswordChangeSerializer,
        responses={
            200: serializers.AccessTokenSerializer,
            **problems(400, 401, 415, 422, 429, 503),
        },
        description=(
            "Ends every session of the account, then starts a new one for the caller: "
            "returns a new access token and sets a new refresh cookie."
        ),
    )
    def post(self, request: Request) -> Response:
        """Change the password."""
        data = serializers.PasswordChangeSerializer(data=request.data)
        data.is_valid(raise_exception=True)
        issued = services.change_password(user=request_user(request), **data.validated_data)
        return _token_response(issued, {})
