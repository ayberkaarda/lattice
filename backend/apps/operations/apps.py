"""Operations application: the operation log, its contract and the operation service."""

from django.apps import AppConfig


class OperationsConfig(AppConfig):
    """Application configuration for ``apps.operations``."""

    name = "apps.operations"
    label = "operations"
    verbose_name = "Operations"
    default_auto_field = "django.db.models.BigAutoField"
