# ADR 0016: Share atomic Redis token buckets across REST and realtime operations

- **Status:** Accepted
- **Date:** 2026-11-26

## Context

The operation endpoint is used by both REST clients and realtime sockets. Separate limits would let a user multiply their allowance by switching transports, while independent check and update calls can over-admit concurrent work. Presence updates also need a per-connection limit.

## Decision

Use one Redis Lua script to check and charge every named token bucket atomically. Buckets refill continuously using Redis server time, hold a configurable burst, and expire after they have refilled. An operation charges the user's shared bucket for REST submissions, undo, redo, and WebSocket `op.submit`; a WebSocket submission also charges its connection bucket. Both are charged or neither is. Presence updates charge a separate bucket per connection. Defaults are operations 20 tokens/second with burst 50, and presence 10/second with burst 10.

The optional settings are `LATTICE_RATE_LIMIT_OPERATIONS_PER_SECOND`, `LATTICE_RATE_LIMIT_OPERATIONS_BURST`, `LATTICE_RATE_LIMIT_PRESENCE_PER_SECOND`, and `LATTICE_RATE_LIMIT_PRESENCE_BURST`. Rejected REST operations return 429 `RATE_LIMITED` and `Retry-After`; WebSocket operations receive `op.reject` with `RATE_LIMITED`. WebSocket operation and presence bucket refusals count toward the abuse close only after the one-second RATE_LIMIT_GRACE_SECONDS grace from the first refusal. A refusal run ends only after a quiet interval with no refusal for that grace period and after the advertised retry time has passed; admitted operations do not end or restart the run. If Redis is unavailable, REST returns 503 `SERVICE_UNAVAILABLE` and WebSocket operations are rejected without being applied; the system never admits uncounted operations. Presence updates are dropped when unavailable.

## Consequences

- Users share one operation allowance across transports and REST operation types, and concurrent requests cannot spend the same token twice.
- Redis is on the admission path; an outage fails closed for operations.
- The Lua script uses multiple Redis keys and assumes a single Redis deployment, not Redis Cluster key-slot routing.
- The previous sliding-window throttle remains in use for authentication and other endpoints; this decision replaces it only for operation submissions, undo, and redo, and adds the realtime presence limit.
