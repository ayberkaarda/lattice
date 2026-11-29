"""Blocking calls from the consumers, run in worker threads.

Database and Redis calls run in the event loop's default executor
(``thread_sensitive=False``), so one slow socket does not serialize the
others behind asgiref's single thread-sensitive thread.
"""

from __future__ import annotations

import functools
from typing import TYPE_CHECKING

from asgiref.sync import sync_to_async
from django.db import close_old_connections

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

__all__ = ["in_db", "in_thread"]


def in_db[**P, R](function: Callable[P, R]) -> Callable[P, Awaitable[R]]:
    """Run a database call in a worker thread and give its connection back afterwards.

    The connection is closed (returned to the pool) inside the call itself:
    asgiref runs the function in a copied context, where a connection opened
    by it is not visible to cleanup that runs outside that context.
    """

    @functools.wraps(function)
    def call(*args: P.args, **kwargs: P.kwargs) -> R:
        close_old_connections()
        try:
            return function(*args, **kwargs)
        finally:
            close_old_connections()

    return sync_to_async(call, thread_sensitive=False)


def in_thread[**P, R](function: Callable[P, R]) -> Callable[P, Awaitable[R]]:
    """Run a blocking call that does not touch the database (Redis) in a worker thread."""
    return sync_to_async(function, thread_sensitive=False)
