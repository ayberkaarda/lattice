"""Celery application for the worker and beat processes.

Run with ``celery -A config worker`` and ``celery -A config beat``. Settings
come from Django settings with the ``CELERY_`` prefix; tasks are discovered
in the ``tasks`` module of every installed app.
"""

import os

from celery import Celery
from celery.beat import PersistentScheduler

from config import beat_health


class HeartbeatScheduler(PersistentScheduler):  # type: ignore[misc]  # Celery is untyped.
    """Keep the persistent schedule and record progress after each completed tick."""

    max_interval = beat_health.MAX_LOOP_INTERVAL_SECONDS

    def tick(self) -> float:
        """Run the scheduler, write its heartbeat, and bound the next idle sleep."""
        interval = float(super().tick())
        beat_health.write_heartbeat()
        # Keep the probe's deadline valid even if Celery receives a larger
        # max_interval through its configuration or command line.
        return min(interval, beat_health.MAX_LOOP_INTERVAL_SECONDS)


os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings.prod")

app = Celery("lattice")
app.config_from_object("django.conf:settings", namespace="CELERY")
app.autodiscover_tasks()
