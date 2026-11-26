"""Accounts application: users, authentication sessions and account tokens."""

from django.apps import AppConfig


class AccountsConfig(AppConfig):
    """Application configuration for ``apps.accounts``."""

    name = "apps.accounts"
    label = "accounts"
    verbose_name = "Accounts"
    default_auto_field = "django.db.models.BigAutoField"

    def ready(self) -> None:
        """Register the OpenAPI extension for the authentication class."""
        from apps.accounts import schema  # noqa: F401, PLC0415
