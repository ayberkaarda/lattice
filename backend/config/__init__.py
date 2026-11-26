"""Project configuration package.

The Celery application is imported here so that every process that loads
Django (web, worker, beat, management commands) publishes tasks through it.
"""

from config.celery import app as celery_app

__all__ = ("celery_app",)
