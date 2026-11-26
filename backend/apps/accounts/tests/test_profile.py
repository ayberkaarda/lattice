from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from django.db import IntegrityError, transaction
from rest_framework.response import Response
from rest_framework.test import APIRequestFactory, force_authenticate
from rest_framework.views import APIView

from apps.accounts.models import User
from apps.accounts.permissions import IsEmailVerified
from apps.accounts.tests.factories import UserFactory
from apps.accounts.tests.helpers import ME, bearer, log_in

if TYPE_CHECKING:
    from rest_framework.request import Request
    from rest_framework.test import APIClient

pytestmark = pytest.mark.django_db


def test_me_returns_the_profile(api_client: APIClient, user: User) -> None:
    response = api_client.get(ME, **bearer(log_in(api_client, user.email)))

    assert response.status_code == 200
    assert response.json() == {
        "id": str(user.id),
        "email": user.email,
        "display_name": user.display_name,
        "avatar_url": None,
        "preferences": {},
        "is_email_verified": True,
        "created_at": user.created_at.isoformat().replace("+00:00", "Z"),
    }
    assert response["Cache-Control"] == "no-store, private"


def test_me_requires_authentication(api_client: APIClient) -> None:
    unauthenticated = api_client.get(ME)
    garbage = api_client.get(ME, HTTP_AUTHORIZATION="Bearer not-a-token")

    assert unauthenticated.status_code == 401
    assert unauthenticated.json()["reason"] == "NOT_AUTHENTICATED"
    assert garbage.status_code == 401
    assert garbage.json()["reason"] == "AUTHENTICATION_FAILED"


def test_patch_updates_only_allowlisted_fields(api_client: APIClient, user: User) -> None:
    auth = bearer(log_in(api_client, user.email))

    response = api_client.patch(
        ME,
        {
            "display_name": "  New Name  ",
            "avatar_url": "https://cdn.example.com/a.png",
            "preferences": {"theme": "dark", "layout": {"kind": "radial"}},
            "email": "hijack@example.com",
            "is_email_verified": False,
            "id": "00000000-0000-0000-0000-000000000000",
        },
        **auth,
    )

    assert response.status_code == 200
    user.refresh_from_db()
    assert user.display_name == "New Name"
    assert user.avatar_url == "https://cdn.example.com/a.png"
    assert user.preferences == {"theme": "dark", "layout": {"kind": "radial"}}
    assert user.email != "hijack@example.com"
    assert user.is_email_verified is True
    assert response.json()["display_name"] == "New Name"


def test_patch_can_clear_the_avatar(api_client: APIClient) -> None:
    user = UserFactory.create(avatar_url="https://cdn.example.com/a.png")
    auth = bearer(log_in(api_client, user.email))

    response = api_client.patch(ME, {"avatar_url": None}, **auth)

    assert response.status_code == 200
    user.refresh_from_db()
    assert user.avatar_url is None


def test_patch_with_nothing_writable_changes_nothing(api_client: APIClient, user: User) -> None:
    auth = bearer(log_in(api_client, user.email))

    response = api_client.patch(ME, {"email": "x@example.com"}, **auth)

    assert response.status_code == 200
    assert response.json()["email"] == user.email


@pytest.mark.parametrize(
    "payload",
    [
        {"avatar_url": "http://cdn.example.com/a.png"},
        {"avatar_url": "javascript:alert(1)"},
        {"avatar_url": "data:image/png;base64,AAAA"},
        {"avatar_url": "https://" + "a" * 2050 + ".com"},
        {"preferences": ["not", "an", "object"]},
        {"preferences": {"blob": "x" * 8200}},
        {"display_name": ""},
        {"display_name": "bad\u200bname"},
    ],
)
def test_patch_rejects_invalid_values(
    api_client: APIClient, user: User, payload: dict[str, object]
) -> None:
    auth = bearer(log_in(api_client, user.email))

    response = api_client.patch(ME, payload, **auth)

    assert response.status_code == 422
    assert set(response.json()["errors"]) == set(payload)


def test_put_is_not_allowed(api_client: APIClient, user: User) -> None:
    auth = bearer(log_in(api_client, user.email))

    response = api_client.put(ME, {"display_name": "x"}, **auth)

    assert response.status_code == 405
    assert response.json()["reason"] == "METHOD_NOT_ALLOWED"


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("avatar_url", "http://insecure.example.com/a.png"),
        ("preferences", ["list"]),
        ("display_name", "   "),
    ],
)
def test_database_constraints_back_the_validation(user: User, field: str, value: object) -> None:
    with pytest.raises(IntegrityError), transaction.atomic():
        User.objects.filter(pk=user.pk).update(**{field: value})


def test_email_is_unique_case_insensitively(user: User) -> None:
    with pytest.raises(IntegrityError), transaction.atomic():
        UserFactory.create(email=user.email.upper())


def test_create_user_hashes_password_and_normalises_domain() -> None:
    user = User.objects.create_user(
        "Grace@EXAMPLE.org", "a very long passphrase", display_name="Grace", is_email_verified=True
    )

    assert user.email == "Grace@example.org"
    assert user.check_password("a very long passphrase")
    assert user.is_email_verified is True
    assert str(user) == "Grace@example.org"
    assert not User.objects.create_user(
        "x@example.org", None, display_name="X"
    ).has_usable_password()


class _VerifiedOnly(APIView):
    permission_classes = (IsEmailVerified,)

    def get(self, request: Request) -> Response:  # noqa: ARG002
        return Response({"ok": True})


@pytest.mark.parametrize(
    ("verified", "status", "reason"),
    [(True, 200, None), (False, 403, "EMAIL_NOT_VERIFIED")],
)
def test_is_email_verified_permission(verified: bool, status: int, reason: str | None) -> None:  # noqa: FBT001
    request = APIRequestFactory().get("/")
    force_authenticate(request, user=UserFactory.create(is_email_verified=verified))

    response = _VerifiedOnly.as_view()(request)

    assert response.status_code == status
    if reason:
        assert response.data["reason"] == reason


def test_is_email_verified_permission_rejects_anonymous() -> None:
    response = _VerifiedOnly.as_view()(APIRequestFactory().get("/"))

    assert response.status_code == 401
