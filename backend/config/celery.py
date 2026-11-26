"""Celery application for the worker and beat processes.

Run with ``celery -A config worker`` and ``celery -A config beat``. Settings
come from Django settings with the ``CELERY_`` prefix; tasks are discovered
in the ``tasks`` module of every installed app.
"""

import os

from celery import Celery

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings.prod")

app = Celery("lattice")
app.config_from_object("django.conf:settings", namespace="CELERY")
app.autodiscover_tasks()
