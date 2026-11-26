"""Exports application: Markdown and JSON downloads of a map."""

from django.apps import AppConfig


class ExportsConfig(AppConfig):
    """Application configuration for ``apps.exports`` (no models)."""

    name = "apps.exports"
    label = "exports"
    verbose_name = "Exports"
    default_auto_field = "django.db.models.BigAutoField"
