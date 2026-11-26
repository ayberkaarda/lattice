"""Model fields backed by PostgreSQL ``citext`` (case-insensitive text).

The ``citext`` extension is created by the first ``accounts`` migration; any
app using these fields must depend on it. Equality, uniqueness and lookups are
case-insensitive in the database, so ``Foo@Example.com`` and ``foo@example.com``
are the same value.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from django.db import models

if TYPE_CHECKING:
    from django.db.backends.base.base import BaseDatabaseWrapper

    _TextBase = models.TextField[str, str]
    _EmailBase = models.EmailField[str, str]
else:
    _TextBase = models.TextField
    _EmailBase = models.EmailField


class CITextField(_TextBase):
    """Case-insensitive text column."""

    description = "Case-insensitive text"

    def db_type(self, connection: BaseDatabaseWrapper) -> str:  # noqa: ARG002
        """Return the column type."""
        return "citext"


class CIEmailField(_EmailBase):
    """Case-insensitive email column; ``max_length`` is validated in Python."""

    description = "Case-insensitive email address"

    def db_type(self, connection: BaseDatabaseWrapper) -> str:  # noqa: ARG002
        """Return the column type."""
        return "citext"
