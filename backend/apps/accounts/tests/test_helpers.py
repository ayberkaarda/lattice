"""Helpers exposed to other apps: request accessors, fields, schema, throttles."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from django.contrib.auth.models import AnonymousUser
from django.core.exceptions import FieldFetchBlocked
from django.db import connection
from drf_spectacular.generators import SchemaGenerator
from rest_framework.exceptions import NotAuthenticated
from rest_framework.request import Request
from rest_framework.test import APIRequestFactory, force_authenticate

from apps.accounts.authentication import SessionJWTAuthentication, request_session_id, request_user
from apps.accounts.models import AccountToken, AuthSession, TokenPurpose
from apps.accounts.sessions import create_session
from apps.accounts.throttles import InvitationThrottle
from apps.accounts.tokens import issue_account_token
from common.fields import CIEmailField, CITextField

if TYPE_CHECKING:
    from apps.accounts.models import User

pytestmark = pytest.mark.django_db


def _authenticated_request(access: str) -> Request:
    raw = APIRequestFactory().get("/", HTTP_AUTHORIZATION=f"Bearer {access}")
    return Request(raw, authenticators=[SessionJWTAuthentication()])


def test_request_user_and_session_id(user: User) -> None:
    issued = create_session(user)
    request = _authenticated_request(issued.access)

    assert request_user(request) == user
    assert request_session_id(request) == issued.session_id


def test_request_accessors_reject_anonymous_requests() -> None:
    request = Request(APIRequestFactory().get("/"), authenticators=[])

    with pytest.raises(NotAuthenticated):
        request_user(request)
    with pytest.raises(NotAuthenticated):
        request_session_id(request)


def test_string_forms_never_contain_secrets(user: User) -> None:
    raw = issue_account_token(user, TokenPurpose.VERIFY_EMAIL)
    create_session(user)

    token = AccountToken.objects.get()
    session = AuthSession.objects.get()
    assert str(token) == f"verify_email:{token.id}"
    assert raw not in str(token)
    assert str(session) == str(session.id)


def test_lazy_loads_raise_in_tests(user: User) -> None:
    create_session(user)
    session = AuthSession.objects.get()

    with pytest.raises(FieldFetchBlocked):
        _ = session.user
    assert AuthSession.objects.select_related("user").get().user == user


def test_citext_fields_use_the_citext_type() -> None:
    assert CITextField().db_type(connection) == "citext"
    assert CIEmailField().db_type(connection) == "citext"


def test_openapi_documents_bearer_scheme_and_auth_paths() -> None:
    generator = SchemaGenerator()  # type: ignore[no-untyped-call]
    schema = generator.get_schema(request=None, public=True)  # type: ignore[no-untyped-call]

    assert schema["components"]["securitySchemes"]["accessToken"]["scheme"] == "bearer"
    assert {
        "/api/v1/auth/register/",
        "/api/v1/auth/verify-email/",
        "/api/v1/auth/verify-email/resend/",
        "/api/v1/auth/login/",
        "/api/v1/auth/logout/",
        "/api/v1/auth/refresh/",
        "/api/v1/auth/me/",
        "/api/v1/auth/password-reset/request/",
        "/api/v1/auth/password-reset/confirm/",
        "/api/v1/auth/password/change/",
    } <= set(schema["paths"])


def test_user_throttles_key_by_user_or_address(user: User) -> None:
    throttle = InvitationThrottle()
    anonymous = Request(APIRequestFactory().get("/", REMOTE_ADDR="10.1.2.3"))
    anonymous.user = AnonymousUser()
    raw = APIRequestFactory().get("/")
    force_authenticate(raw, user=user)
    authenticated = Request(raw)
    authenticated.user = user

    assert throttle.get_cache_key(anonymous, view=None) == "throttle_invitation_ip:10.1.2.3"  # type: ignore[arg-type]
    assert throttle.get_cache_key(authenticated, view=None) == f"throttle_invitation_user:{user.pk}"  # type: ignore[arg-type]


@pytest.mark.django_db(transaction=True)
def test_row_locks_require_a_transaction(user: User) -> None:
    from apps.accounts.locks import lock_user  # noqa: PLC0415

    with pytest.raises(RuntimeError, match="inside transaction"):
        lock_user(user.pk)


def test_issuing_for_a_missing_user_fails() -> None:
    import uuid  # noqa: PLC0415

    from apps.accounts.models import User as UserModel  # noqa: PLC0415

    with pytest.raises(UserModel.DoesNotExist):
        issue_account_token(UserModel(pk=uuid.uuid7()), TokenPurpose.VERIFY_EMAIL)


def test_throttle_without_a_rate_admits_everything() -> None:
    throttle = InvitationThrottle()
    throttle.rate = None
    request = Request(APIRequestFactory().get("/"))

    assert throttle.allow_request(request, view=None) is True  # type: ignore[arg-type]
