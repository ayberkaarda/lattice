"""Fixtures shared by every test package (tests/ and apps/*/tests/)."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from django.core.cache import cache
from django.db.models import query
from django.db.models.fetch_modes import FETCH_RAISE
from rest_framework.test import APIClient

if TYPE_CHECKING:
    from collections.abc import Iterator


@pytest.fixture(autouse=True)
def _raise_on_lazy_loads(monkeypatch: pytest.MonkeyPatch) -> None:
    """Make every queryset raise on lazy loads, so N+1 queries fail tests.

    Rows loaded from the database refuse to fetch deferred fields or related
    objects that were not selected up front (``select_related`` /
    ``prefetch_related`` / ``only``). Objects built in Python are unaffected.
    """
    monkeypatch.setattr(query, "DEFAULT_FETCH_MODE", FETCH_RAISE)


@pytest.fixture(autouse=True)
def _clear_cache() -> Iterator[None]:
    """Start every test with empty throttle counters."""
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def api_client() -> APIClient:
    """Return an anonymous DRF test client."""
    return APIClient()
