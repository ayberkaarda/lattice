"""Fixtures of the export tests (the map world of the maps app)."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from apps.exports.throttles import ExportThrottle
from apps.maps.tests.conftest import MapWorld, maps_world

if TYPE_CHECKING:
    from pytest_django.fixtures import Settings

__all__ = ["MapWorld", "maps_world"]


@pytest.fixture(autouse=True)
def _generous_throttle(monkeypatch: pytest.MonkeyPatch) -> None:
    """Lift the rate for tests that export often (the throttle test lowers it)."""
    rates = {**ExportThrottle.THROTTLE_RATES, "map_export": "100000/1s"}
    monkeypatch.setattr(ExportThrottle, "THROTTLE_RATES", rates)


@pytest.fixture(autouse=True)
def _many_export_slots(settings: Settings) -> None:
    """Tests that leave responses unread keep their slots; the slot tests lower this."""
    settings.LATTICE_EXPORT_MAX_CONCURRENT = 1000
