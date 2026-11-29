"""Beat heartbeat writer and stdlib-only freshness probe.

Run ``python config/beat_health.py`` in containers to bypass the configuration
package's Celery import. ``python -m config.beat_health`` is also supported.
"""

import logging
import math
import sys
import time
from pathlib import Path

HEARTBEAT_PATH = Path("/run/beat/heartbeat")
BOOT_ID_PATH = Path("/proc/sys/kernel/random/boot_id")
MAX_LOOP_INTERVAL_SECONDS = 30.0
# Three idle intervals leave room for scheduling work and container contention.
HEARTBEAT_MAX_AGE_SECONDS = 3 * MAX_LOOP_INTERVAL_SECONDS

logger = logging.getLogger(__name__)


def current_boot_id() -> str:
    """Return the kernel boot id, or an empty string where it is unavailable.

    The monotonic clock restarts at boot, so a heartbeat is only comparable when
    the writer and the probe saw the same boot.
    """
    try:
        return BOOT_ID_PATH.read_text().strip()
    except OSError:
        return ""


def write_heartbeat() -> None:
    """Record a completed tick; a filesystem failure must not stop scheduling.

    The file holds the boot id and a monotonic timestamp, which unlike the file
    mtime cannot be skewed by wall clock steps. The monotonic clock is shared by
    processes on one kernel, so the probe can compare against it directly.
    """
    temporary = HEARTBEAT_PATH.with_name(HEARTBEAT_PATH.name + ".tmp")
    try:
        temporary.write_text(f"{current_boot_id()}\n{time.monotonic()!r}\n")
        temporary.replace(HEARTBEAT_PATH)
    except OSError:
        logger.warning("Could not write beat heartbeat", exc_info=True)


def main() -> int:
    """Return zero for a fresh heartbeat, or one for an absent/unreadable one."""
    try:
        content = HEARTBEAT_PATH.read_text()
    except OSError:
        return 1
    boot_id, _, stamp = content.partition("\n")
    try:
        written = float(stamp)
    except ValueError:
        return 1
    if not math.isfinite(written) or boot_id != current_boot_id():
        return 1
    age = time.monotonic() - written
    # Fail closed on future timestamps as well as stale ones.
    return 0 if 0 <= age <= HEARTBEAT_MAX_AGE_SECONDS else 1


if __name__ == "__main__":  # pragma: no cover - exercised by the container probe
    sys.exit(main())
