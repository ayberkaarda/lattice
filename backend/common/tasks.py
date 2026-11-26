"""Typed helpers for Celery tasks.

Celery ships no type information, so tasks are declared with
:func:`background_task`, which keeps the wrapped function's signature visible
to mypy, and enqueued with :func:`enqueue_on_commit`, which defers publishing
until the surrounding transaction has committed (a rolled-back request never
sends an email, and a worker never sees rows that are not committed yet).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Protocol, cast

from celery import shared_task
from django.db import transaction

if TYPE_CHECKING:
    from collections.abc import Callable


class BackgroundTask[**P](Protocol):
    """The part of a Celery task used by application code."""

    name: str

    def __call__(self, *args: P.args, **kwargs: P.kwargs) -> None:
        """Run the task body synchronously in the current process."""

    def delay(self, *args: P.args, **kwargs: P.kwargs) -> Any:  # noqa: ANN401
        """Publish the task to the broker."""


def background_task[**P](
    *, name: str, **options: object
) -> Callable[[Callable[P, None]], BackgroundTask[P]]:
    """Declare a Celery task with an explicit, stable ``name``.

    Results are never stored; tasks communicate through the database.
    """

    def decorate(func: Callable[P, None]) -> BackgroundTask[P]:
        task = shared_task(name=name, ignore_result=True, **options)(func)
        return cast("BackgroundTask[P]", task)

    return decorate


def enqueue_on_commit[**P](task: BackgroundTask[P], *args: P.args, **kwargs: P.kwargs) -> None:
    """Publish ``task`` once the current transaction commits (at once outside one).

    Publishing failures are logged and do not fail the already committed request.
    """
    transaction.on_commit(lambda: task.delay(*args, **kwargs), robust=True)
