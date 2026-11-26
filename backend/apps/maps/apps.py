"""Maps application: maps, nodes, links and per-user view state."""

from django.apps import AppConfig


class MapsConfig(AppConfig):
    """Application configuration for ``apps.maps``."""

    name = "apps.maps"
    label = "maps"
    verbose_name = "Maps"
    default_auto_field = "django.db.models.BigAutoField"
