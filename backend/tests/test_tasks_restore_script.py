"""The restore script of tasks.py, run by a real POSIX shell against stub tools.

The stubs stand in for createdb, dropdb, pg_restore and psql so each failure
point (staging name taken, broken dump, swap error with or without a commit,
lost connection during the check) can be forced. The real PostgreSQL behaviour
is exercised by ``tasks.py prod-smoke``.
"""

from __future__ import annotations

import os
import shutil
import subprocess
from typing import TYPE_CHECKING

import pytest

from tests.test_tasks_release import tasks

if TYPE_CHECKING:
    from pathlib import Path

SH = shutil.which("sh")
pytestmark = pytest.mark.skipif(SH is None, reason="needs a POSIX shell")

# Each stub logs its arguments (and, for psql, which statement it got) and
# exits as the test environment says.
STUBS = {
    "createdb": 'echo "createdb $*" >> "$LOG"; exit "${CREATEDB_EXIT:-0}"',
    "dropdb": 'echo "dropdb $*" >> "$LOG"; exit 0',
    "pg_restore": 'cat > /dev/null; echo "pg_restore" >> "$LOG"; exit "${PG_RESTORE_EXIT:-0}"',
    "psql": """sql=$(cat)
case "$sql" in
  *BEGIN*) echo "psql swap" >> "$LOG"; exit "${SWAP_EXIT:-0}" ;;
  *"WHERE oid"*) echo "psql where" >> "$LOG"
    [ -n "${WHERE_FAILS:-}" ] && exit 2
    case "${WHERE:-}" in live) echo lattice ;; staging) echo "$STAGING" ;; esac ;;
  *"datname = :'staging'"*) echo 4242 ;;
  *) echo "restore: recovery copies kept: lattice_pre_x" ;;
esac
exit 0""",
}


def _restore(tmp_path: Path, **environment: str) -> tuple[int, str, list[str]]:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name, body in STUBS.items():
        path = bin_dir / name
        path.write_text(f"#!/bin/sh\n{body}\n", encoding="utf-8", newline="\n")
        path.chmod(0o755)
    log = tmp_path / "calls.log"
    log.touch()
    env = {
        **os.environ,
        "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
        "POSTGRES_DB": "lattice",
        "POSTGRES_USER": "lattice",
        "LOG": str(log),
        **environment,
    }
    assert SH is not None
    # The staging name has a timestamp; the stubs learn it from the script.
    script = tasks.PG_RESTORE.replace(
        'export PGUSER="$POSTGRES_USER"', 'export PGUSER="$POSTGRES_USER" STAGING="$staging"'
    )
    result = subprocess.run(  # noqa: S603 - fixed shell, test-owned script
        [SH, "-c", script],
        env=env,
        input=b"PGDMP",
        capture_output=True,
        check=False,
    )
    output = (result.stdout + result.stderr).decode()
    return result.returncode, output, log.read_text(encoding="utf-8").splitlines()


def test_a_successful_restore_swaps_and_drops_nothing(tmp_path: Path) -> None:
    code, output, calls = _restore(tmp_path)

    assert code == 0
    assert "restore: lattice replaced" in output
    assert not [call for call in calls if call.startswith("dropdb")]


def test_a_taken_staging_name_is_refused_and_not_dropped(tmp_path: Path) -> None:
    code, output, calls = _restore(tmp_path, CREATEDB_EXIT="1")

    assert code == tasks.RESTORE_UNCHANGED
    assert "live database lattice is unchanged" in output
    assert "pg_restore" not in calls
    assert not [call for call in calls if call.startswith("dropdb")]


def test_a_broken_dump_drops_only_its_own_staging_copy(tmp_path: Path) -> None:
    code, output, calls = _restore(tmp_path, PG_RESTORE_EXIT="1")

    assert code == tasks.RESTORE_UNCHANGED
    assert "unchanged" in output
    (dropped,) = [call for call in calls if call.startswith("dropdb")]
    assert dropped.startswith("dropdb --force -- lattice_restore_")
    assert "psql swap" not in calls


def test_a_swap_that_committed_before_the_error_counts_as_done(tmp_path: Path) -> None:
    # The COMMIT went through, then the connection or its answer was lost.
    code, output, calls = _restore(tmp_path, SWAP_EXIT="2", WHERE="live")

    assert code == 0
    assert "the swap committed" in output
    assert "restore: lattice replaced" in output
    assert not [call for call in calls if call.startswith("dropdb")]


def test_a_swap_that_did_not_commit_leaves_the_live_database(tmp_path: Path) -> None:
    code, output, calls = _restore(tmp_path, SWAP_EXIT="3", WHERE="staging")

    assert code == tasks.RESTORE_UNCHANGED
    assert "unchanged" in output
    (dropped,) = [call for call in calls if call.startswith("dropdb")]
    assert "lattice_restore_" in dropped


def test_an_unverifiable_swap_is_reported_as_unknown(tmp_path: Path) -> None:
    code, output, calls = _restore(tmp_path, SWAP_EXIT="2", WHERE_FAILS="1")

    assert code == tasks.RESTORE_UNKNOWN
    assert "UNKNOWN" in output
    assert "do not start" in output
    assert not [call for call in calls if call.startswith("dropdb")]
