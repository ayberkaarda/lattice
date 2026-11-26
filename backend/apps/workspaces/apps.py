"""Workspaces application: workspaces, memberships, invitations and roles."""

from django.apps import AppConfig


class WorkspacesConfig(AppConfig):
    """Application configuration for ``apps.workspaces``."""

    name = "apps.workspaces"
    label = "workspaces"
    verbose_name = "Workspaces"
    default_auto_field = "django.db.models.BigAutoField"
