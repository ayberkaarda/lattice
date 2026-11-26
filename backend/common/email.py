"""Outgoing email.

Email is only ever sent from Celery tasks: request handlers enqueue a task
with :func:`common.tasks.enqueue_on_commit` and the task composes the message
and calls :func:`send_plain_email`. Message bodies may contain secrets such as
one-time links, so they are never logged.
"""

from __future__ import annotations

from django.conf import settings
from django.core.mail import EmailMessage


def send_plain_email(*, to: str, subject: str, body: str) -> None:
    """Send a plain-text email to one recipient through the default mailer.

    Raises on delivery failure so that the calling task can retry.
    """
    EmailMessage(
        subject=subject,
        body=body,
        from_email=settings.DEFAULT_FROM_EMAIL,
        to=[to],
    ).send(fail_silently=False)
