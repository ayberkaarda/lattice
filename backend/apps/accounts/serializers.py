"""Request and response shapes of the authentication API (I/O only)."""

from __future__ import annotations

import json
import unicodedata
from typing import Any

from rest_framework import serializers

from apps.accounts.models import (
    AVATAR_URL_MAX_LENGTH,
    DISPLAY_NAME_MAX_LENGTH,
    PREFERENCES_MAX_BYTES,
    User,
    validate_avatar_url,
)
from common.serializer_fields import StrictCharField, StrictEmailField

EMAIL_MAX_LENGTH = 254
# Long enough for any passphrase, short enough to bound hashing work.
PASSWORD_MAX_LENGTH = 1024
TOKEN_MAX_LENGTH = 128


def clean_display_name(value: str) -> str:
    """Reject control characters; surrounding whitespace is already stripped."""
    if any(unicodedata.category(char) in {"Cc", "Cf"} for char in value):
        msg = "The display name contains unsupported characters."
        raise serializers.ValidationError(msg)
    return value


def _contains_nul(value: object) -> bool:
    """Return whether any key or string inside a JSON value holds U+0000."""
    if isinstance(value, str):
        return "\x00" in value
    if isinstance(value, dict):
        return any(_contains_nul(key) or _contains_nul(item) for key, item in value.items())
    if isinstance(value, list):
        return any(_contains_nul(item) for item in value)
    return False


class PasswordField(StrictCharField):
    """Write-only password input, never trimmed."""

    def __init__(self, **kwargs: Any) -> None:  # noqa: ANN401
        """Configure the field."""
        kwargs.setdefault("write_only", True)
        kwargs.setdefault("trim_whitespace", False)
        kwargs.setdefault("max_length", PASSWORD_MAX_LENGTH)
        kwargs.setdefault("style", {"input_type": "password"})
        super().__init__(**kwargs)


class RegisterSerializer(serializers.Serializer[Any]):
    """New account: address, display name and password."""

    email = StrictEmailField(max_length=EMAIL_MAX_LENGTH)
    display_name = StrictCharField(max_length=DISPLAY_NAME_MAX_LENGTH)
    password = PasswordField()

    def validate_display_name(self, value: str) -> str:
        """Reject control characters."""
        return clean_display_name(value)


class LoginSerializer(serializers.Serializer[Any]):
    """Credentials."""

    email = StrictEmailField(max_length=EMAIL_MAX_LENGTH)
    password = PasswordField(max_length=PASSWORD_MAX_LENGTH)


class TokenSerializer(serializers.Serializer[Any]):
    """A one-time token from an email link."""

    token = StrictCharField(max_length=TOKEN_MAX_LENGTH, trim_whitespace=True)


class EmailSerializer(serializers.Serializer[Any]):
    """An email address."""

    email = StrictEmailField(max_length=EMAIL_MAX_LENGTH)


class PasswordResetConfirmSerializer(serializers.Serializer[Any]):
    """Reset token and the new password."""

    token = StrictCharField(max_length=TOKEN_MAX_LENGTH, trim_whitespace=True)
    new_password = PasswordField()


class PasswordChangeSerializer(serializers.Serializer[Any]):
    """Current and new password."""

    current_password = PasswordField()
    new_password = PasswordField()


class UserSerializer(serializers.ModelSerializer[User]):
    """The caller's own account; only profile fields are writable."""

    display_name = StrictCharField(max_length=DISPLAY_NAME_MAX_LENGTH)
    avatar_url = StrictCharField(
        max_length=AVATAR_URL_MAX_LENGTH,
        allow_null=True,
        required=False,
        validators=[validate_avatar_url],
        help_text="https URL of the avatar image, or null.",
    )
    preferences = serializers.DictField(
        required=False, help_text="Client preferences, at most 8 kB of JSON."
    )

    class Meta:
        model = User
        fields = (
            "id",
            "email",
            "display_name",
            "avatar_url",
            "preferences",
            "is_email_verified",
            "created_at",
        )
        read_only_fields = ("id", "email", "is_email_verified", "created_at")

    def validate_display_name(self, value: str) -> str:
        """Reject control characters."""
        return clean_display_name(value)

    def validate_preferences(self, value: dict[str, Any]) -> dict[str, Any]:
        """Refuse U+0000 (PostgreSQL jsonb cannot store it) and cap the serialised size."""
        if _contains_nul(value):
            msg = "Preferences must not contain the character U+0000."
            raise serializers.ValidationError(msg)
        size = len(json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode())
        if size > PREFERENCES_MAX_BYTES:
            msg = f"Preferences must not exceed {PREFERENCES_MAX_BYTES} bytes of JSON."
            raise serializers.ValidationError(msg)
        return value


class AccessTokenSerializer(serializers.Serializer[Any]):
    """A short-lived bearer token; the refresh token travels in the cookie."""

    access = serializers.CharField()
    access_expires_at = serializers.DateTimeField()


class LoginResponseSerializer(AccessTokenSerializer):
    """Login result: access token and the account."""

    user = UserSerializer()
