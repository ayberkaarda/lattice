"""The shared Redis token bucket (common.ratelimit)."""

from __future__ import annotations

import asyncio
import threading
from typing import TYPE_CHECKING

import pytest
import redis
from django.conf import settings

from common import ratelimit
from common.ratelimit import (
    KEY_PREFIX,
    Bucket,
    BucketRate,
    Decision,
    RateLimitUnavailable,
    TokenBucketLimiter,
    get_limiter,
    operation_buckets,
    operation_rate,
    presence_bucket,
    presence_rate,
)

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Iterator

    from pytest_django.fixtures import Settings

UNREACHABLE_URL = "redis://127.0.0.1:1/0"


class FakeClock:
    """A controllable clock in milliseconds."""

    def __init__(self, now: int = 1_000_000) -> None:
        self.now = now

    def __call__(self) -> int:
        return self.now

    def advance(self, milliseconds: int) -> None:
        self.now += milliseconds


@pytest.fixture
def clock() -> FakeClock:
    return FakeClock()


@pytest.fixture
def limiter(clock: FakeClock) -> Iterator[TokenBucketLimiter]:
    instance = TokenBucketLimiter(clock=clock)
    yield instance
    instance.close()


@pytest.fixture
def raw() -> Iterator[redis.Redis]:
    client = redis.Redis.from_url(settings.REDIS_URL, decode_responses=True)
    yield client
    client.close()


def _run[T](limiter: TokenBucketLimiter, make: Callable[[], Awaitable[T]]) -> T:
    """Run a coroutine in a fresh loop and close that loop's client afterwards."""

    async def main() -> T:
        try:
            return await make()
        finally:
            await limiter.aclose()

    return asyncio.run(main())


OPS = BucketRate(per_second=20, burst=50)


def _drain(limiter: TokenBucketLimiter, *buckets: Bucket) -> int:
    admitted = 0
    while limiter.take(*buckets).allowed:
        admitted += 1
    return admitted


# ---------------------------------------------------------------- arithmetic


def test_a_full_bucket_admits_the_burst_then_waits_for_one_token(
    limiter: TokenBucketLimiter,
) -> None:
    bucket = Bucket("ops:user:a", OPS)

    decisions = [limiter.take(bucket) for _ in range(51)]

    assert all(decision.allowed for decision in decisions[:50])
    assert decisions[50] == Decision(allowed=False, retry_after=0.05)


def test_tokens_refill_at_the_rate(limiter: TokenBucketLimiter, clock: FakeClock) -> None:
    bucket = Bucket("ops:user:a", OPS)
    _drain(limiter, bucket)

    clock.advance(25)
    half = limiter.take(bucket)
    clock.advance(25)
    one = limiter.take(bucket)
    again = limiter.take(bucket)
    clock.advance(500)
    ten = _drain(limiter, bucket)

    assert half == Decision(allowed=False, retry_after=0.025)
    assert one.allowed
    assert again == Decision(allowed=False, retry_after=0.05)
    assert ten == 10


def test_refill_never_exceeds_the_burst(limiter: TokenBucketLimiter, clock: FakeClock) -> None:
    bucket = Bucket("ops:user:a", OPS)
    _drain(limiter, bucket)

    clock.advance(3_600_000)

    assert _drain(limiter, bucket) == 50


def test_a_clock_going_backwards_refills_nothing(
    limiter: TokenBucketLimiter, clock: FakeClock
) -> None:
    bucket = Bucket("ops:user:a", BucketRate(per_second=1, burst=2))
    _drain(limiter, bucket)

    clock.advance(-10_000)
    behind = limiter.take(bucket)
    clock.advance(11_000)
    caught_up = limiter.take(bucket)

    assert not behind.allowed
    assert caught_up.allowed


def test_cost_takes_several_tokens(limiter: TokenBucketLimiter) -> None:
    bucket = Bucket("ops:user:a", BucketRate(per_second=10, burst=5))

    first = limiter.take(bucket, cost=3)
    second = limiter.take(bucket, cost=3)

    assert first.allowed
    assert second == Decision(allowed=False, retry_after=0.1)


def test_idle_buckets_expire_once_they_would_be_full(
    limiter: TokenBucketLimiter, raw: redis.Redis
) -> None:
    limiter.take(Bucket("ops:user:a", OPS))

    ttl = raw.pttl(KEY_PREFIX + "ops:user:a")

    assert 2_500 < ttl <= 3_500  # burst / rate = 2.5 s, plus one second of slack


def test_the_redis_clock_is_used_without_an_injected_clock(raw: redis.Redis) -> None:
    get_limiter.cache_clear()
    limiter = get_limiter()
    try:
        decision = limiter.take(Bucket("ops:user:server-clock", OPS))
        stamp = int(raw.hget(KEY_PREFIX + "ops:user:server-clock", "ts") or 0)
        seconds, micros = raw.time()
    finally:
        limiter.close()
        get_limiter.cache_clear()

    assert decision.allowed
    assert get_limiter() is get_limiter()
    assert abs(seconds * 1000 + micros // 1000 - stamp) < 5_000


# ---------------------------------------------------------------- several buckets


def test_admission_is_all_or_nothing_across_buckets(
    limiter: TokenBucketLimiter, raw: redis.Redis
) -> None:
    user = Bucket("ops:user:a", BucketRate(per_second=20, burst=100))
    connection = Bucket("ops:conn:c1", BucketRate(per_second=20, burst=2))

    decisions = [limiter.take(user, connection) for _ in range(3)]

    assert [decision.allowed for decision in decisions] == [True, True, False]
    # The rejected third admission charged neither bucket.
    assert float(raw.hget(KEY_PREFIX + user.key, "t") or 0) == 98
    assert float(raw.hget(KEY_PREFIX + connection.key, "t") or 0) == 0


def test_the_wait_is_that_of_the_emptiest_bucket(limiter: TokenBucketLimiter) -> None:
    fast = Bucket("ops:conn:c1", BucketRate(per_second=20, burst=1))
    slow = Bucket("ops:user:a", BucketRate(per_second=2, burst=1))
    limiter.take(fast, slow)

    assert limiter.take(fast, slow) == Decision(allowed=False, retry_after=0.5)


def test_connections_of_one_user_have_separate_buckets(limiter: TokenBucketLimiter) -> None:
    user = Bucket("ops:user:a", BucketRate(per_second=20, burst=1000))
    first = Bucket("ops:conn:c1", OPS)
    second = Bucket("ops:conn:c2", OPS)

    drained = _drain(limiter, user, first)

    assert drained == 50
    assert limiter.take(user, second).allowed


def test_rest_and_websocket_draw_from_the_same_user_bucket(limiter: TokenBucketLimiter) -> None:
    rest = operation_buckets("u1")
    websocket = operation_buckets("u1", "c1")

    over_rest = sum(limiter.take(*rest).allowed for _ in range(30))
    over_websocket = _run(limiter, lambda: _count_async(limiter, websocket, attempts=30))

    assert (over_rest, over_websocket) == (30, 20)
    assert limiter.take(*operation_buckets("u2", "c2")).allowed


async def _count_async(
    limiter: TokenBucketLimiter, buckets: tuple[Bucket, ...], *, attempts: int
) -> int:
    decisions = [await limiter.atake(*buckets) for _ in range(attempts)]
    return sum(decision.allowed for decision in decisions)


def test_operation_buckets_name_the_user_and_the_connection() -> None:
    rest = operation_buckets("u1")
    websocket = operation_buckets("u1", "c1")

    assert [bucket.key for bucket in rest] == ["ops:user:u1"]
    assert [bucket.key for bucket in websocket] == ["ops:user:u1", "ops:conn:c1"]
    assert all(bucket.rate == BucketRate(20, 50) for bucket in websocket)


# ---------------------------------------------------------------- presence


def test_presence_updates_are_limited_per_connection(limiter: TokenBucketLimiter) -> None:
    decisions = [limiter.take(presence_bucket("c1")) for _ in range(11)]

    assert all(decision.allowed for decision in decisions[:10])
    assert decisions[10] == Decision(allowed=False, retry_after=0.1)
    assert limiter.take(presence_bucket("c2")).allowed
    # Presence never spends operation tokens.
    assert _drain(limiter, *operation_buckets("u1", "c1")) == 50


# ---------------------------------------------------------------- concurrency


def test_concurrent_threads_never_overdraw_the_bucket(limiter: TokenBucketLimiter) -> None:
    bucket = Bucket("ops:user:a", OPS)
    admitted: list[bool] = []
    lock = threading.Lock()
    start = threading.Barrier(16)

    def worker() -> None:
        start.wait()
        for _ in range(10):
            allowed = limiter.take(bucket).allowed
            with lock:
                admitted.append(allowed)

    threads = [threading.Thread(target=worker) for _ in range(16)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert len(admitted) == 160
    assert sum(admitted) == 50


def test_concurrent_coroutines_never_overdraw_the_bucket(limiter: TokenBucketLimiter) -> None:
    buckets = operation_buckets("u1", "c1")

    async def burst() -> list[Decision]:
        return list(await asyncio.gather(*(limiter.atake(*buckets) for _ in range(120))))

    decisions = _run(limiter, burst)

    assert sum(decision.allowed for decision in decisions) == 50


# ---------------------------------------------------------------- Redis down


def test_an_unreachable_redis_fails_closed() -> None:
    limiter = TokenBucketLimiter(UNREACHABLE_URL)
    try:
        with pytest.raises(RateLimitUnavailable):
            limiter.take(presence_bucket("c1"))
        with pytest.raises(RateLimitUnavailable):
            _run(limiter, lambda: limiter.atake(*operation_buckets("u1", "c1")))
    finally:
        limiter.close()


# ---------------------------------------------------------------- configuration


def test_rates_default_to_the_specification() -> None:
    assert operation_rate() == BucketRate(per_second=20, burst=50)
    assert presence_rate() == BucketRate(per_second=10, burst=10)


def test_rates_follow_the_settings(settings: Settings) -> None:
    settings.LATTICE_RATE_LIMIT_OPERATIONS_PER_SECOND = 5
    settings.LATTICE_RATE_LIMIT_OPERATIONS_BURST = 7
    settings.LATTICE_RATE_LIMIT_PRESENCE_PER_SECOND = 2.5
    settings.LATTICE_RATE_LIMIT_PRESENCE_BURST = 3

    assert operation_rate() == BucketRate(per_second=5, burst=7)
    assert presence_bucket("c1").rate == BucketRate(per_second=2.5, burst=3)


@pytest.mark.parametrize(
    ("per_second", "burst"), [(0, 1), (-1, 1), (float("nan"), 1), (float("inf"), 1), (1, 0)]
)
def test_invalid_rates_are_refused(per_second: float, burst: int) -> None:
    with pytest.raises(ValueError, match="Bucket"):
        BucketRate(per_second=per_second, burst=burst)


def test_invalid_admissions_are_refused(limiter: TokenBucketLimiter) -> None:
    small = Bucket("ops:conn:c1", BucketRate(per_second=1, burst=2))

    with pytest.raises(ValueError, match="bucket"):
        limiter.take()
    with pytest.raises(ValueError, match="Cost"):
        limiter.take(small, cost=3)
    with pytest.raises(ValueError, match="Cost"):
        limiter.take(small, cost=0)


def test_closing_unused_clients_is_harmless() -> None:
    limiter = TokenBucketLimiter()
    limiter.close()
    asyncio.run(limiter.aclose())

    assert ratelimit.KEY_PREFIX == "lattice:bucket:"
