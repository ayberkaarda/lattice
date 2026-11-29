"""Section 9, authentication settings: hasher, password policy, token lifetimes, cookie."""

from __future__ import annotations

from datetime import timedelta

from django.conf import settings
from django.contrib.auth.hashers import make_password
from django.contrib.auth.password_validation import get_default_password_validators
from django.utils.module_loading import import_string
from rest_framework.parsers import JSONParser

from common.parsers import MAX_JSON_DEPTH, BoundedJSONParser


def test_argon2_hashes_every_new_password() -> None:
    assert settings.PASSWORD_HASHERS[0] == "django.contrib.auth.hashers.Argon2PasswordHasher"
    assert make_password("correct-horse-battery-staple").startswith("argon2$argon2id$")


def test_the_password_policy_has_every_validator() -> None:
    names = {type(validator).__name__ for validator in get_default_password_validators()}
    minimum = next(
        validator
        for validator in get_default_password_validators()
        if type(validator).__name__ == "MinimumLengthValidator"
    )

    assert names == {
        "UserAttributeSimilarityValidator",
        "MinimumLengthValidator",
        "CommonPasswordValidator",
        "NumericPasswordValidator",
    }
    assert getattr(minimum, "min_length", 0) >= 12


def test_tokens_are_short_lived_and_rotated() -> None:
    jwt = settings.SIMPLE_JWT

    lifetime = jwt["ACCESS_TOKEN_LIFETIME"]
    assert isinstance(lifetime, timedelta)
    assert lifetime <= timedelta(minutes=15)
    assert jwt["ROTATE_REFRESH_TOKENS"] is True
    assert jwt["BLACKLIST_AFTER_ROTATION"] is True
    assert jwt["LEEWAY"] == 0
    assert jwt["AUTH_HEADER_TYPES"] == ("Bearer",)


def test_the_refresh_cookie_is_the_host_only_secure_one() -> None:
    assert settings.LATTICE_REFRESH_COOKIE_NAME == "__Host-lattice_rt"
    assert settings.LATTICE_REFRESH_COOKIE_SECURE is True


def test_everything_requires_authentication_unless_a_view_opts_out() -> None:
    framework = settings.REST_FRAMEWORK

    assert framework["DEFAULT_PERMISSION_CLASSES"] == ["rest_framework.permissions.IsAuthenticated"]
    assert framework["DEFAULT_AUTHENTICATION_CLASSES"] == [
        "apps.accounts.authentication.SessionJWTAuthentication"
    ]
    assert framework["NUM_PROXIES"] == 0


def test_bodies_are_json_only_and_depth_bounded() -> None:
    parsers = settings.REST_FRAMEWORK["DEFAULT_PARSER_CLASSES"]
    assert isinstance(parsers, list)
    (parser,) = (import_string(path) for path in parsers)

    assert issubclass(parser, JSONParser)
    assert issubclass(parser, BoundedJSONParser)
    assert parser.media_type == "application/json"
    assert MAX_JSON_DEPTH <= 64
