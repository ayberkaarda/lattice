"""Liveness and readiness endpoints for container platforms and the edge proxy.

``/readyz`` must answer within a bounded time even when a dependency is
stalled or misconfigured. Each check runs on a small dedicated thread pool and
the view waits at most ``READINESS_TIMEOUT_SECONDS`` for all of them; a check
that has not finished by then counts as failed. The pool is bounded, so stuck
checks can never pile up threads: once every worker is busy, further checks
queue, time out and report ``error`` as well.
"""

from __future__ import annotations

import concurrent.futures
from functools import cache
from http import HTTPStatus
from typing import TYPE_CHECKING, Literal

import redis
import structlog
from django.conf import settings
from django.db import connection
from django.http import JsonResponse
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_safe
from redis.backoff import NoBackoff
from redis.retry import Retry

if TYPE_CHECKING:
    from collections.abc import Callable

    from django.http import HttpRequest

CheckStatus = Literal["ok", "error"]

READINESS_TIMEOUT_SECONDS = 2.0
READINESS_WORKERS = 4
REDIS_TIMEOUT_SECONDS = 1.0

logger = structlog.get_logger("lattice.health")

_executor = concurrent.futures.ThreadPoolExecutor(
    max_workers=READINESS_WORKERS, thread_name_prefix="readiness"
)


@cache
def redis_client() -> redis.Redis:
    """Return a process-wide Redis client with short timeouts and no retries for probing."""
    return redis.Redis.from_url(
        settings.REDIS_URL,
        socket_connect_timeout=REDIS_TIMEOUT_SECONDS,
        socket_timeout=REDIS_TIMEOUT_SECONDS,
        retry=Retry(NoBackoff(), retries=0),
    )


def check_database() -> None:
    """Run a trivial query on the default database; raises on failure."""
    try:
        with connection.cursor() as cursor:
            cursor.execute("SELECT 1")
    finally:
        # The check runs on a pool thread: hand its connection back right away.
        connection.close()


def check_redis() -> None:
    """Ping Redis; raises on failure."""
    redis_client().ping()


CHECKS: dict[str, Callable[[], None]] = {
    "database": check_database,
    "redis": check_redis,
}


def run_checks() -> dict[str, CheckStatus]:
    """Run every check concurrently and report each within the readiness deadline."""
    futures = {name: _executor.submit(CHECKS[name]) for name in CHECKS}
    concurrent.futures.wait(futures.values(), timeout=READINESS_TIMEOUT_SECONDS)
    results: dict[str, CheckStatus] = {}
    for name, future in futures.items():
        if not future.done():
            future.cancel()
            logger.warning("readiness_check_failed", dependency=name, error="Timeout")
            results[name] = "error"
        elif (error := future.exception()) is not None:
            logger.warning("readiness_check_failed", dependency=name, error=type(error).__name__)
            results[name] = "error"
        else:
            results[name] = "ok"
    return results


@never_cache
@require_safe
def healthz(_request: HttpRequest) -> JsonResponse:
    """Report that the process is up; never touches a dependency."""
    return JsonResponse({"status": "ok"})


@never_cache
@require_safe
def readyz(_request: HttpRequest) -> JsonResponse:
    """Report whether the database and Redis are reachable."""
    checks = run_checks()
    ready = all(status == "ok" for status in checks.values())
    return JsonResponse(
        {"status": "ok" if ready else "error", "checks": checks},
        status=HTTPStatus.OK if ready else HTTPStatus.SERVICE_UNAVAILABLE,
    )
