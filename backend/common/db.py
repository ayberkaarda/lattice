"""Bounded database transactions shared by every service that takes row locks.

:func:`bounded_atomic` is ``transaction.atomic()`` with ``lock_timeout`` and
``statement_timeout`` set for the transaction (``set_config(..., true)``, so
the values end with the transaction and never stay on a pooled connection).
Lock timeouts, cancelled statements, deadlocks, serialization failures and
an exhausted connection pool surface as :class:`ResourceBusy` (503
``SERVICE_UNAVAILABLE``, retry), never as a 500 or an unbounded wait. Call
it before the first lock is taken: the timeouts only bound statements that
run after :func:`apply_timeouts`.

Nested inside an outer transaction, the timeouts last until the outer
transaction ends (``SET LOCAL`` semantics). The limits are
``LATTICE_DB_LOCK_TIMEOUT_MS`` and
``LATTICE_DB_STATEMENT_TIMEOUT_MS``.
"""

from __future__ import annotations

from contextlib import contextmanager
from typing import TYPE_CHECKING

from django.conf import settings
from django.db import OperationalError, connection, transaction
from psycopg import errors as pg_errors
from psycopg_pool import PoolTimeout

from common.exceptions import DomainServiceUnavailable

if TYPE_CHECKING:
    from collections.abc import Iterator

__all__ = ["BUSY_ERRORS", "ResourceBusy", "apply_timeouts", "bounded_atomic", "busy_as_error"]

BUSY_ERRORS = (
    pg_errors.LockNotAvailable,
    pg_errors.QueryCanceled,
    pg_errors.DeadlockDetected,
    pg_errors.SerializationFailure,
    # No pooled connection became free within LATTICE_DB_POOL_TIMEOUT.
    PoolTimeout,
)


class ResourceBusy(DomainServiceUnavailable):
    """A lock or statement did not finish in time, or the database aborted a race."""

    default_detail = "The resource is busy. Try again."


@contextmanager
def busy_as_error() -> Iterator[None]:
    """Translate lock waits, timeouts, deadlocks and serialization failures."""
    try:
        yield
    except OperationalError as error:
        if isinstance(error.__cause__, BUSY_ERRORS):
            raise ResourceBusy from error
        raise


def apply_timeouts() -> None:
    """Bound lock waits and statements for the rest of the current transaction."""
    lock_ms = int(settings.LATTICE_DB_LOCK_TIMEOUT_MS)
    statement_ms = int(settings.LATTICE_DB_STATEMENT_TIMEOUT_MS)
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT set_config('lock_timeout', %s, true), "
            "set_config('statement_timeout', %s, true)",
            [f"{lock_ms}ms", f"{statement_ms}ms"],
        )


#: Set on a connection while a bounded transaction is open on it, so nested
#: bounded blocks do not set the (still active) timeouts again.
_BOUNDED_FLAG = "lattice_bounded_transaction"


@contextmanager
def bounded_atomic() -> Iterator[None]:
    """``transaction.atomic()`` with bounded waits; busy outcomes become :class:`ResourceBusy`."""
    with busy_as_error(), transaction.atomic():
        outermost = not getattr(connection, _BOUNDED_FLAG, False)
        if outermost:
            apply_timeouts()
            setattr(connection, _BOUNDED_FLAG, True)
        try:
            yield
        finally:
            if outermost:
                setattr(connection, _BOUNDED_FLAG, False)
