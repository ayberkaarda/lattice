"""Content of the account emails.

Links point at the web app and carry tokens in the URL fragment
(``#token=...``), which browsers never send to a server, so tokens stay out
of access logs and ``Referer`` headers.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from django.conf import settings

if TYPE_CHECKING:
    from apps.accounts.models import User

VERIFY_EMAIL_PATH = "/auth/verify-email"
RESET_PASSWORD_PATH = "/auth/reset-password"  # noqa: S105 - a URL path
LOGIN_PATH = "/auth/login"
FORGOT_PASSWORD_PATH = "/auth/forgot-password"  # noqa: S105 - a URL path


@dataclass(frozen=True, slots=True)
class EmailContent:
    """Subject and plain-text body of one message."""

    subject: str
    body: str


def _link(path: str, token: str | None = None) -> str:
    base = settings.LATTICE_FRONTEND_URL.rstrip("/") + path
    return f"{base}#token={token}" if token else base


def verification_email(user: User, token: str) -> EmailContent:
    """Ask the user to confirm their address."""
    return EmailContent(
        subject="Confirm your Lattice email address",
        body=(
            f"Hello {user.display_name},\n\n"
            "Confirm your email address by opening this link within 24 hours:\n\n"
            f"{_link(VERIFY_EMAIL_PATH, token)}\n\n"
            "If you did not create a Lattice account, ignore this message.\n"
        ),
    )


def account_exists_email(user: User) -> EmailContent:
    """Tell the owner of an address that someone tried to register it again."""
    return EmailContent(
        subject="You already have a Lattice account",
        body=(
            f"Hello {user.display_name},\n\n"
            "Someone tried to create a Lattice account with this email address, "
            "but an account already exists.\n\n"
            f"Log in: {_link(LOGIN_PATH)}\n"
            f"Forgot your password? {_link(FORGOT_PASSWORD_PATH)}\n\n"
            "If this was not you, you can ignore this message.\n"
        ),
    )


def password_reset_email(user: User, token: str) -> EmailContent:
    """Send a password reset link."""
    return EmailContent(
        subject="Reset your Lattice password",
        body=(
            f"Hello {user.display_name},\n\n"
            "Choose a new password by opening this link within 1 hour:\n\n"
            f"{_link(RESET_PASSWORD_PATH, token)}\n\n"
            "If you did not ask for a password reset, ignore this message; "
            "your password stays unchanged.\n"
        ),
    )
