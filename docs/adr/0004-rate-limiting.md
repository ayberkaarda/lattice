# ADR 0004: Rate limit with an atomic Redis sliding window

- **Status:** Accepted; superseded in part by [ADR 0016](0016-shared-token-bucket.md)
- **Date:** 2026-11-26

## Context

Login, registration, password reset, and invitations can be abused by guessing or flooding. DRF's built-in throttles read, decide, and write the request history in separate cache calls, so parallel requests can all be admitted on the last slot. Limits keyed by email must not store addresses in clear text.

## Decision

Implement DRF throttle classes whose admission is a single Lua script on Redis: it trims a sorted set per key, counts, and records the request atomically (a sliding window). Rates are configured in `DEFAULT_THROTTLE_RATES` as `<count>/<multiplier><unit>`, for example `10/15m`. Authentication endpoints are limited per client address and, where an address is submitted, per hashed and normalised email. Authenticated endpoints are limited per user. Rejected requests get 429 `RATE_LIMITED` with `Retry-After`.

## Consequences

- Limits hold under concurrency and across processes.
- Throttling depends on Redis availability and a correct client-address chain.
- Every new throttled endpoint needs a named rate in settings.
