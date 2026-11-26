"""The refresh cookie is a host-only ``__Host-`` cookie (review item 3).

A ``__Host-`` cookie must be ``Secure``, have ``Path=/`` and no ``Domain``,
so a sibling site under the same parent domain cannot set or overwrite it.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from django.test import override_settings

from apps.accounts.tests.helpers import CSRF_HEADERS, LOGOUT, REFRESH, log_in

if TYPE_CHECKING:
    from http.cookies import Morsel

    from rest_framework.test import APIClient

    from apps.accounts.models import User

pytestmark = pytest.mark.django_db

HOST_COOKIE = "__Host-lattice_rt"


def _assert_host_cookie(morsel: Morsel[str]) -> None:
    assert morsel["path"] == "/"
    assert morsel["domain"] == ""
    assert morsel["secure"] is True
    assert morsel["httponly"] is True
    assert morsel["samesite"] == "Strict"


def test_login_sets_a_host_only_cookie(api_client: APIClient, user: User) -> None:
    response = log_in(api_client, user.email)

    assert set(response.cookies) == {HOST_COOKIE}
    _assert_host_cookie(response.cookies[HOST_COOKIE])


def test_refresh_and_logout_set_and_clear_with_identical_attributes(
    api_client: APIClient, user: User
) -> None:
    log_in(api_client, user.email)

    rotated = api_client.post(REFRESH, **CSRF_HEADERS)
    cleared = api_client.post(LOGOUT, **CSRF_HEADERS)

    _assert_host_cookie(rotated.cookies[HOST_COOKIE])
    _assert_host_cookie(cleared.cookies[HOST_COOKIE])
    assert cleared.cookies[HOST_COOKIE].value == ""
    assert cleared.cookies[HOST_COOKIE]["max-age"] == 0


def test_domain_cookie_names_a_sibling_could_inject_are_ignored(
    api_client: APIClient, user: User
) -> None:
    # A sibling can set a parent-domain cookie under any non-__Host- name.
    attacker = log_in(api_client, user.email)
    injected = attacker.cookies[HOST_COOKIE].value
    victim = type(api_client)()
    victim.cookies["__Secure-lattice_rt"] = injected
    victim.cookies["lattice_rt"] = injected

    response = victim.post(REFRESH, **CSRF_HEADERS)

    assert response.status_code == 401
    assert response.json()["reason"] == "NOT_AUTHENTICATED"


@override_settings(
    LATTICE_REFRESH_COOKIE_NAME="lattice_rt_dev", LATTICE_REFRESH_COOKIE_SECURE=False
)
def test_development_override_uses_a_separate_non_secure_name(
    api_client: APIClient, user: User
) -> None:
    login = log_in(api_client, user.email)

    morsel = login.cookies["lattice_rt_dev"]
    assert morsel["secure"] == ""
    assert morsel["path"] == "/"
    assert HOST_COOKIE not in login.cookies
    assert api_client.post(REFRESH, **CSRF_HEADERS).status_code == 200
