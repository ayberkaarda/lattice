from __future__ import annotations

import time
from typing import TYPE_CHECKING, Any

import pytest
from django.core.cache import cache
from rest_framework.request import Request
from rest_framework.test import APIRequestFactory

from apps.accounts import throttles
from apps.accounts.tests.factories import DEFAULT_PASSWORD, UserFactory
from apps.accounts.tests.helpers import (
    LOGIN,
    PASSWORD_CHANGE,
    REGISTER,
    RESEND,
    RESET_CONFIRM,
    RESET_REQUEST,
    bearer,
    log_in,
)
from apps.accounts.throttles import (
    ClientIPThrottle,
    EmailThrottle,
    LatticeRateThrottle,
    LoginEmailThrottle,
)

if TYPE_CHECKING:
    from collections.abc import Iterator

    from rest_framework.test import APIClient

pytestmark = pytest.mark.django_db


def _login(client: APIClient, email: str, ip: str, password: str = "wrong password!") -> int:  # noqa: S107
    response = client.post(LOGIN, {"email": email, "password": password}, REMOTE_ADDR=ip)
    return int(response.status_code)


def test_login_is_limited_to_five_attempts_per_email(api_client: APIClient) -> None:
    user = UserFactory.create()

    statuses = [_login(api_client, user.email, f"10.0.0.{n}") for n in range(5)]
    blocked = api_client.post(
        LOGIN, {"email": user.email.upper(), "password": DEFAULT_PASSWORD}, REMOTE_ADDR="10.0.1.1"
    )

    assert statuses == [401] * 5
    # Even the right password from a new address is refused while locked.
    assert blocked.status_code == 429
    assert blocked.json()["reason"] == "RATE_LIMITED"
    assert 1 <= int(blocked["Retry-After"]) <= 15 * 60
    # Other accounts are unaffected.
    other = UserFactory.create()
    assert _login(api_client, other.email, "10.0.1.1", DEFAULT_PASSWORD) == 200


def test_login_is_limited_to_ten_attempts_per_ip(api_client: APIClient) -> None:
    statuses = [_login(api_client, f"person{n}@example.com", "10.0.0.1") for n in range(10)]

    assert statuses == [401] * 10
    assert _login(api_client, "person99@example.com", "10.0.0.1") == 429
    assert _login(api_client, "person99@example.com", "10.0.0.2") == 401


def test_forwarded_for_header_does_not_change_the_client_identity(api_client: APIClient) -> None:
    for n in range(10):
        api_client.post(
            LOGIN,
            {"email": f"p{n}@example.com", "password": "wrong password!"},
            REMOTE_ADDR="10.0.0.1",
            HTTP_X_FORWARDED_FOR=f"192.0.2.{n}",
        )

    assert _login(api_client, "last@example.com", "10.0.0.1") == 429


def test_register_is_limited_per_ip(api_client: APIClient) -> None:
    payload = {"display_name": "Someone", "password": "short"}
    statuses = [
        api_client.post(REGISTER, {**payload, "email": f"r{n}@example.com"}).status_code
        for n in range(11)
    ]

    assert statuses == [422] * 10 + [429]


def test_password_reset_request_is_limited_per_email_and_ip(api_client: APIClient) -> None:
    per_email = [
        api_client.post(
            RESET_REQUEST, {"email": "victim@example.com"}, REMOTE_ADDR=f"10.0.0.{n}"
        ).status_code
        for n in range(6)
    ]
    per_ip = [
        api_client.post(
            RESET_REQUEST, {"email": f"x{n}@example.com"}, REMOTE_ADDR="10.0.9.9"
        ).status_code
        for n in range(11)
    ]

    assert per_email == [202] * 5 + [429]
    assert per_ip == [202] * 10 + [429]


def test_token_confirmation_is_limited_per_ip(api_client: APIClient) -> None:
    statuses = [
        api_client.post(
            RESET_CONFIRM, {"token": f"guess-{n}", "new_password": "x" * 20}
        ).status_code
        for n in range(31)
    ]

    assert statuses == [422] * 30 + [429]


def test_verification_resend_is_limited_per_user(api_client: APIClient) -> None:
    user = UserFactory.create(is_email_verified=False)
    auth = bearer(log_in(api_client, user.email))

    statuses = [api_client.post(RESEND, **auth).status_code for _ in range(6)]

    assert statuses == [202] * 5 + [429]


def test_password_change_is_limited_per_user(api_client: APIClient) -> None:
    user = UserFactory.create()
    auth = bearer(log_in(api_client, user.email))
    body = {"current_password": "wrong password!", "new_password": "x" * 20}

    statuses = [api_client.post(PASSWORD_CHANGE, body, **auth).status_code for _ in range(11)]

    assert statuses == [422] * 10 + [429]


def test_throttle_keys_do_not_contain_the_email(api_client: APIClient) -> None:
    _login(api_client, "secret.person@example.com", "10.0.0.1")

    keys = [str(key) for key in cache._cache.get_client().keys("*")]  # type: ignore[attr-defined]  # noqa: SLF001

    assert keys
    assert not any("secret.person" in key for key in keys)


@pytest.mark.parametrize(
    ("rate", "expected"),
    [("10/15m", (10, 900)), ("5/h", (5, 3600)), ("3/day", (3, 86400)), ("1/s", (1, 1))],
)
def test_rate_parsing_supports_multipliers(rate: str, expected: tuple[int, int]) -> None:
    assert LatticeRateThrottle.parse_rate(LoginEmailThrottle(), rate) == expected


def test_rate_parsing_rejects_garbage() -> None:
    throttle = LoginEmailThrottle()

    assert throttle.parse_rate(None) == (None, None)
    with pytest.raises(ValueError, match="Invalid throttle rate"):
        throttle.parse_rate("ten per minute")


@pytest.mark.parametrize("data", [{}, {"email": ""}, {"email": 5}, ["a@example.com"]])
def test_email_throttle_skips_requests_without_an_email(data: object) -> None:
    from rest_framework.parsers import JSONParser  # noqa: PLC0415
    from rest_framework.request import Request  # noqa: PLC0415

    request = Request(APIRequestFactory().post(LOGIN, data, format="json"), parsers=[JSONParser()])

    throttle: EmailThrottle = LoginEmailThrottle()

    assert throttle.get_cache_key(request, view=None) is None  # type: ignore[arg-type]


def test_worker_clock_skew_cannot_shorten_the_window(
    api_client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = UserFactory.create()
    for n in range(5):
        _login(api_client, user.email, f"10.0.3.{n}")
    # A worker whose clock runs an hour ahead must not prune the others' entries.
    monkeypatch.setattr(LatticeRateThrottle, "timer", staticmethod(lambda: time.time() + 3600))

    assert _login(api_client, user.email, "10.0.3.9") == 429


class _TwoPerSecond(ClientIPThrottle):
    scope = "test_two_per_second"
    rate = "2/s"


def test_window_expires_on_the_redis_clock() -> None:
    request = Request(APIRequestFactory().get("/", REMOTE_ADDR="10.0.4.1"))
    throttle = _TwoPerSecond()

    admitted = [_TwoPerSecond().allow_request(request, view=None) for _ in range(2)]  # type: ignore[arg-type]
    blocked = throttle.allow_request(request, view=None)  # type: ignore[arg-type]
    wait = throttle.wait()
    time.sleep(1.05)

    assert admitted == [True, True]
    assert blocked is False
    assert wait is not None
    assert 0 < wait <= 1
    assert _TwoPerSecond().allow_request(request, view=None) is True  # type: ignore[arg-type]


@pytest.fixture
def unreachable_redis(settings: Any) -> Iterator[None]:  # noqa: ANN401
    settings.REDIS_URL = "redis://127.0.0.1:1/0"
    throttles._admit_script.cache_clear()  # noqa: SLF001
    yield
    throttles._admit_script.cache_clear()  # noqa: SLF001


@pytest.mark.usefixtures("unreachable_redis")
def test_throttle_fails_closed_with_503_when_redis_is_down(
    api_client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[int] = []
    monkeypatch.setattr("apps.accounts.services.log_in", lambda **_kwargs: calls.append(1))

    response = api_client.post(LOGIN, {"email": "a@example.com", "password": "whatever pw!"})

    assert response.status_code == 503
    assert response["Content-Type"] == "application/problem+json"
    assert response.json()["reason"] == "SERVICE_UNAVAILABLE"
    assert calls == []
