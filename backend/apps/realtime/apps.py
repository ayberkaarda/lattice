"""Realtime application: tickets, the map WebSocket consumer and revocation."""

from django.apps import AppConfig


class RealtimeConfig(AppConfig):
    """Application configuration for ``apps.realtime``."""

    name = "apps.realtime"
    label = "realtime"
    verbose_name = "Realtime"
    default_auto_field = "django.db.models.BigAutoField"

    def ready(self) -> None:
        """Close the sockets of revoked sessions (``accounts.signals.sessions_revoked``)."""
        from apps.accounts.signals import sessions_revoked  # noqa: PLC0415
        from apps.realtime import revocation  # noqa: PLC0415

        sessions_revoked.connect(
            revocation.on_sessions_revoked, dispatch_uid="realtime.sessions_revoked"
        )
