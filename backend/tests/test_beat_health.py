import os
import time
from pathlib import Path
from typing import TYPE_CHECKING
from unittest.mock import Mock

import pytest
from celery import Celery
from celery.beat import PersistentScheduler

from config import beat_health
from config.celery import HeartbeatScheduler

if TYPE_CHECKING:
    from collections.abc import Iterator


@pytest.fixture
def heartbeat(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / "heartbeat"
    monkeypatch.setattr(beat_health, "HEARTBEAT_PATH", path)
    return path


@pytest.fixture
def scheduler(tmp_path: Path) -> Iterator[HeartbeatScheduler]:
    app = Celery("beat-health-test", set_as_current=False)
    app.conf.update(beat_schedule={}, result_expires=0)
    scheduler = HeartbeatScheduler(
        app=app,
        schedule_filename=str(tmp_path / "celerybeat-schedule"),
    )
    try:
        yield scheduler
    finally:
        scheduler.close()
        app.close()


def _write_state(path: Path, boot_id: str, stamp: float) -> None:
    path.write_text(f"{boot_id}\n{stamp!r}\n")


def test_tick_creates_and_refreshes_heartbeat(
    scheduler: HeartbeatScheduler, heartbeat: Path
) -> None:
    assert not heartbeat.exists()
    assert scheduler.tick() <= beat_health.MAX_LOOP_INTERVAL_SECONDS
    assert heartbeat.is_file()
    _write_state(heartbeat, "stale", 0.0)

    scheduler.tick()

    assert not heartbeat.read_text().startswith("stale\n")
    assert beat_health.main() == 0


@pytest.mark.parametrize("wall_offset", [-3600.0, 3600.0])
def test_probe_ignores_wall_clock_steps_when_fresh(
    heartbeat: Path, monkeypatch: pytest.MonkeyPatch, wall_offset: float
) -> None:
    monkeypatch.setattr(beat_health, "current_boot_id", lambda: "boot-a")
    monkeypatch.setattr(time, "monotonic", lambda: 500.0)
    beat_health.write_heartbeat()
    # A wall clock step leaves the mtime far in the future or past.
    stepped = time.time() + wall_offset
    os.utime(heartbeat, (stepped, stepped))
    monkeypatch.setattr(time, "monotonic", lambda: 510.0)

    assert beat_health.main() == 0


def test_probe_reports_stale_despite_fresh_wall_clock_mtime(
    heartbeat: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(beat_health, "current_boot_id", lambda: "boot-a")
    _write_state(heartbeat, "boot-a", 100.0)  # mtime is "now" on the wall clock
    monkeypatch.setattr(time, "monotonic", lambda: 100.0 + 91.0)

    assert beat_health.main() == 1


@pytest.mark.parametrize(
    ("stamp", "now", "expected"),
    [(100.0, 100.0, 0), (100.0, 190.0, 0), (100.0, 190.001, 1), (100.0, 99.0, 1)],
)
def test_probe_checks_monotonic_age(
    heartbeat: Path,
    monkeypatch: pytest.MonkeyPatch,
    stamp: float,
    now: float,
    expected: int,
) -> None:
    monkeypatch.setattr(beat_health, "current_boot_id", lambda: "boot-a")
    _write_state(heartbeat, "boot-a", stamp)
    monkeypatch.setattr(time, "monotonic", lambda: now)

    assert beat_health.main() == expected


def test_boot_id_mismatch_is_unhealthy(heartbeat: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(beat_health, "current_boot_id", lambda: "boot-b")
    _write_state(heartbeat, "boot-a", 100.0)
    monkeypatch.setattr(time, "monotonic", lambda: 100.0)

    assert beat_health.main() == 1


@pytest.mark.parametrize("content", ["", "boot-a\n", "boot-a\nnot-a-number\n", "boot-a\nnan\n"])
def test_malformed_heartbeat_is_unhealthy(
    heartbeat: Path, monkeypatch: pytest.MonkeyPatch, content: str
) -> None:
    monkeypatch.setattr(beat_health, "current_boot_id", lambda: "boot-a")
    heartbeat.write_text(content)

    assert beat_health.main() == 1


def test_missing_boot_id_falls_back_to_monotonic_only(
    heartbeat: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(beat_health, "BOOT_ID_PATH", heartbeat.parent / "absent")
    assert beat_health.current_boot_id() == ""
    monkeypatch.setattr(time, "monotonic", lambda: 10.0)
    beat_health.write_heartbeat()
    monkeypatch.setattr(time, "monotonic", lambda: 20.0)

    assert beat_health.main() == 0


def test_missing_heartbeat_is_unhealthy(heartbeat: Path) -> None:
    assert not heartbeat.exists()
    assert beat_health.main() == 1


def test_unwritable_directory_does_not_stop_scheduler(
    scheduler: HeartbeatScheduler,
    heartbeat: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    # Simulate permissions rather than chmod, which is ineffective as root
    # and behaves differently on Windows.
    write = Mock(side_effect=PermissionError)
    monkeypatch.setattr(Path, "write_text", write)

    assert scheduler.tick() <= beat_health.MAX_LOOP_INTERVAL_SECONDS
    assert not heartbeat.exists()
    write.assert_called_once()
    assert "Could not write beat heartbeat" in caplog.text


def test_unreadable_heartbeat_is_unhealthy(
    heartbeat: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert not heartbeat.exists()
    read = Mock(side_effect=PermissionError)
    monkeypatch.setattr(Path, "read_text", read)

    assert beat_health.main() == 1
    read.assert_called_once_with()


@pytest.mark.parametrize(("interval", "expected"), [(0.0, 0.0), (12.0, 12.0), (300.0, 30.0)])
def test_tick_preserves_shorter_delays_and_caps_longer_ones(
    scheduler: HeartbeatScheduler,
    heartbeat: Path,
    monkeypatch: pytest.MonkeyPatch,
    interval: float,
    expected: float,
) -> None:
    tick = Mock(return_value=interval)
    monkeypatch.setattr(PersistentScheduler, "tick", tick)

    assert scheduler.tick() == expected
    assert heartbeat.is_file()
    tick.assert_called_once_with()


def test_incomplete_tick_does_not_refresh_heartbeat(
    scheduler: HeartbeatScheduler, heartbeat: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    tick = Mock(side_effect=RuntimeError("scheduler failed"))
    monkeypatch.setattr(PersistentScheduler, "tick", tick)

    with pytest.raises(RuntimeError, match="scheduler failed"):
        scheduler.tick()

    assert not heartbeat.exists()
