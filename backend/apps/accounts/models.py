"""Account models: users, authentication sessions and purpose-bound tokens.

Models stay thin. Reads live in ``selectors.py``; every write goes through
``services.py``, ``sessions.py`` or ``tokens.py``.
"""

from __future__ import annotations

import uuid
from typing import ClassVar

from django.contrib.auth.base_user import AbstractBaseUser, BaseUserManager
from django.core.validators import URLValidator
from django.db import models
from django.db.models.functions import Length
from django.db.models.lookups import Exact
from django.utils import timezone

from common.fields import CIEmailField

DISPLAY_NAME_MAX_LENGTH = 100
AVATAR_URL_MAX_LENGTH = 2048
PREFERENCES_MAX_BYTES = 8 * 1024
TOKEN_HASH_BYTES = 32

validate_avatar_url = URLValidator(schemes=["https"])


class UserManager(BaseUserManager["User"]):
    """Manager whose ``create_user`` normalises the email and hashes the password."""

    use_in_migrations = True

    def create_user(
        self,
        email: str,
        password: str | None,
        *,
        display_name: str,
        **extra_fields: object,
    ) -> User:
        """Create a user; ``password=None`` creates an account that cannot log in."""
        user = self.model(email=self.normalize_email(email), display_name=display_name)
        for name, value in extra_fields.items():
            setattr(user, name, value)
        user.set_password(password)
        user.save(using=self._db)
        return user


class User(AbstractBaseUser):
    """A person who can log in. Users are deactivated, never deleted."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid7, editable=False)
    email = CIEmailField(unique=True)
    display_name = models.CharField(max_length=DISPLAY_NAME_MAX_LENGTH)
    avatar_url = models.TextField(null=True, blank=True, validators=[validate_avatar_url])  # noqa: DJ001 - null means "no avatar"
    preferences = models.JSONField(default=dict, blank=True)
    is_email_verified = models.BooleanField(default=False)
    is_active = models.BooleanField(default=True)
    created_at = models.DateTimeField(default=timezone.now, editable=False)

    objects: ClassVar[UserManager] = UserManager()

    USERNAME_FIELD = "email"
    EMAIL_FIELD = "email"
    REQUIRED_FIELDS: ClassVar[list[str]] = ["display_name"]

    class Meta:
        db_table = "accounts_user"
        constraints: ClassVar[list[models.BaseConstraint]] = [
            models.CheckConstraint(
                condition=Exact(
                    models.Func(
                        models.F("preferences"),
                        function="jsonb_typeof",
                        output_field=models.TextField(),
                    ),
                    models.Value("object"),
                ),
                name="accounts_user_preferences_is_object",
            ),
            models.CheckConstraint(
                condition=models.Q(avatar_url__isnull=True)
                | models.Q(avatar_url__startswith="https://"),
                name="accounts_user_avatar_url_https",
            ),
            models.CheckConstraint(
                condition=models.Q(display_name__regex=r"\S"),
                name="accounts_user_display_name_not_blank",
            ),
        ]

    def __str__(self) -> str:
        """Return the email address."""
        return str(self.email)


class RevokeReason(models.TextChoices):
    """Why an authentication session was revoked."""

    LOGOUT = "logout", "Logout"
    REUSE_DETECTED = "reuse_detected", "Refresh token reuse"
    PASSWORD_RESET = "password_reset", "Password reset"
    PASSWORD_CHANGE = "password_change", "Password change"


class TokenPurpose(models.TextChoices):
    """What an account token may be used for."""

    VERIFY_EMAIL = "verify_email", "Verify email"
    RESET_PASSWORD = "reset_password", "Reset password"


class AuthSession(models.Model):
    """One login: a refresh-token family rotated under a row lock.

    ``current_jti`` identifies the only refresh token that may rotate. After a
    rotation the previous token stays usable until ``previous_valid_until``
    (grace window) and then only returns the same successor. Any other reuse
    revokes the whole family.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid7, editable=False)
    user = models.ForeignKey(User, on_delete=models.CASCADE, related_name="auth_sessions")
    current_jti = models.UUIDField(unique=True)
    current_issued_at = models.DateTimeField()
    previous_jti = models.UUIDField(null=True, blank=True)
    previous_valid_until = models.DateTimeField(null=True, blank=True)
    expires_at = models.DateTimeField()
    revoked_at = models.DateTimeField(null=True, blank=True)
    revoke_reason = models.CharField(max_length=32, choices=RevokeReason.choices, blank=True)
    created_at = models.DateTimeField(default=timezone.now, editable=False)
    last_refreshed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "accounts_auth_session"
        indexes: ClassVar[list[models.Index]] = [
            models.Index(
                fields=["user"],
                condition=models.Q(revoked_at__isnull=True),
                name="accounts_session_user_active",
            ),
            models.Index(fields=["expires_at"], name="accounts_session_expires"),
        ]
        constraints: ClassVar[list[models.BaseConstraint]] = [
            models.CheckConstraint(
                condition=models.Q(previous_jti__isnull=True, previous_valid_until__isnull=True)
                | models.Q(previous_jti__isnull=False, previous_valid_until__isnull=False),
                name="accounts_session_previous_pair",
            ),
            models.CheckConstraint(
                condition=models.Q(revoked_at__isnull=True, revoke_reason="")
                | (models.Q(revoked_at__isnull=False) & ~models.Q(revoke_reason="")),
                name="accounts_session_revoked_pair",
            ),
            models.CheckConstraint(
                condition=models.Q(revoke_reason__in=["", *RevokeReason.values]),
                name="accounts_session_revoke_reason_valid",
            ),
        ]

    def __str__(self) -> str:
        """Return the session id."""
        return str(self.id)


class AccountToken(models.Model):
    """A one-time token sent by email, bound to one purpose, user and address.

    Only the SHA-256 hash of the token is stored. ``used_at`` marks
    consumption; ``revoked_at`` marks tokens invalidated by a newer token of
    the same purpose or by a password change.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid7, editable=False)
    user = models.ForeignKey(User, on_delete=models.CASCADE, related_name="account_tokens")
    purpose = models.CharField(max_length=32, choices=TokenPurpose.choices)
    token_hash = models.BinaryField(max_length=TOKEN_HASH_BYTES, unique=True)
    email = CIEmailField()
    created_at = models.DateTimeField(default=timezone.now, editable=False)
    expires_at = models.DateTimeField()
    used_at = models.DateTimeField(null=True, blank=True)
    revoked_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "accounts_account_token"
        indexes: ClassVar[list[models.Index]] = [
            models.Index(fields=["expires_at"], name="accounts_token_expires"),
        ]
        constraints: ClassVar[list[models.BaseConstraint]] = [
            # At most one usable token per user and purpose; issuance revokes the
            # previous one under the user lock, this is the database backstop.
            models.UniqueConstraint(
                fields=["user", "purpose"],
                condition=models.Q(used_at__isnull=True, revoked_at__isnull=True),
                name="accounts_token_one_open_per_purpose",
            ),
            models.CheckConstraint(
                condition=models.Q(purpose__in=TokenPurpose.values),
                name="accounts_token_purpose_valid",
            ),
            models.CheckConstraint(
                condition=Exact(Length("token_hash"), TOKEN_HASH_BYTES),
                name="accounts_token_hash_length",
            ),
            models.CheckConstraint(
                condition=models.Q(expires_at__gt=models.F("created_at")),
                name="accounts_token_expires_after_creation",
            ),
        ]

    def __str__(self) -> str:
        """Return the purpose and id, never the token."""
        return f"{self.purpose}:{self.id}"
