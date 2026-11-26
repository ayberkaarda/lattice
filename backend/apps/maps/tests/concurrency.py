"""Helpers for tests that run real concurrent transactions on separate connections.

Each :class:`Worker` runs a callable in its own thread, so Django gives it its
own database connection. Tests coordinate with events and
:func:`wait_until_blocked`, which polls ``pg_blocking_pids`` until a backend
waits for a lock held by another session.
"""

from __future__ import annotations

import threading
import time
from typing import TYPE_CHECKING, Any

import pytest
from django.db import connection, connections

if TYPE_CHECKING:
    from collections.abc import Callable

TIMEOUT_SECONDS = 20


def backend_pid() -> int:
    """Return the backend pid of this thread's connection."""
    with connection.cursor() as cursor:
        cursor.execute("SELECT pg_backend_pid()")
        row = cursor.fetchone()
    assert row is not None
    return int(row[0])


def wait_until_blocked(pid: int) -> None:
    """Wait until backend ``pid`` waits for a lock held by another session."""
    deadline = time.monotonic() + TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        with connection.cursor() as cursor:
            cursor.execute("SELECT cardinality(pg_blocking_pids(%s)) > 0", [pid])
            row = cursor.fetchone()
        if row is not None and row[0]:
            return
        time.sleep(0.02)
    pytest.fail(f"backend {pid} never blocked")


class Worker:
    """Run ``target`` in a thread with its own connection; record result or error."""

    def __init__(self, target: Callable[[], Any]) -> None:
        self.target = target
        self.result: Any = None
        self.error: BaseException | None = None
        self.pid: int | None = None
        self._ready = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)

    def _run(self) -> None:
        try:
            self.pid = backend_pid()
            self._ready.set()
            self.result = self.target()
        except BaseException as error:  # noqa: BLE001 - reported to the test thread
            self.error = error
        finally:
            self._ready.set()
            connections.close_all()

    def start(self) -> Worker:
        """Start the thread and wait until its connection is open."""
        self._thread.start()
        assert self._ready.wait(TIMEOUT_SECONDS)
        return self

    def join(self) -> Worker:
        """Wait for the thread to finish."""
        self._thread.join(TIMEOUT_SECONDS)
        assert not self._thread.is_alive(), "worker did not finish"
        return self

    @property
    def alive(self) -> bool:
        """Whether the thread is still running."""
        return self._thread.is_alive()


def wait_for(event: threading.Event) -> None:
    """Wait for ``event`` or fail the test."""
    assert event.wait(TIMEOUT_SECONDS), "event never set"
