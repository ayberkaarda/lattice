# ADR 0015: Authenticate and revoke realtime sockets with one-time tickets

- **Status:** Accepted
- **Date:** 2026-11-26

## Context

Browsers need an authenticated WebSocket for map collaboration, but putting a bearer access token in a URL can expose it in logs and intermediaries. A connection must be scoped to one map and must stop reading or writing promptly when its account, session, membership, role, or map state changes.

## Decision

An authenticated member obtains a short-lived ticket with `POST /api/v1/realtime/tickets/`. Tickets contain 256 random bits; Redis stores only the SHA-256 key and claims binding the user, live auth session, and map, for 30 seconds. The WebSocket route is `/ws/maps/{map_id}/?ticket=...`. An ASGI middleware before routing requires exactly one `Origin` matching `LATTICE_ALLOWED_ORIGINS` (scheme, host, and port, case-insensitive); missing, repeated, `null`, and other origins are refused before acceptance. The socket atomically consumes its ticket with Redis `GETDEL`, then re-reads account/session status, membership, map archive state, and version in PostgreSQL. A ticket is single-use and cannot authorize another map.

The consumer sends `hello` with the map version, role, connection id, and current presence. It handles ping/pong, operation submissions through the same parsing and operation service as REST, canonical operation broadcasts, presence updates, and `auth.renew`. Renewal consumes another one-time ticket bound to the same user, auth session, and map; refresh rotation retains that session id, while a different session closes the socket with 4401. The socket also closes when the session expires, including before the 15-minute renewal deadline. Idle sockets close after 60 seconds, frames over 64 KiB are rejected, and the per-user socket limit defaults to 10. A per-connection control-frame budget limits ping and renewal frames (1 per second, burst 5); refused frames count toward the abuse-close threshold. Socket leases last 150 seconds, are refreshed during revalidation, and expire after a crashed worker; loss of a lease at the user limit closes with 4429, while Redis remaining unavailable beyond the lease closes with 1013.

Authorization is refreshed at least every 60 seconds and checked before each inbound operation and every outbound content frame. Per-user and per-map revocation generations are opaque random tokens rewritten on each revocation; a missing token is unknown and forces a PostgreSQL re-read. Every content frame, including `hello`, passes its authorization gate immediately before sending. The `hello` payload is rebuilt if the gate re-reads authorization; after three changing re-reads during one hello, the socket closes with 1013. Revocation notifications run after commit, and each socket independently reads PostgreSQL; the 60-second refresh recovers missed notifications. A process death between commit and token rewrite is covered only by that 60-second refresh (as is a failed rewrite and invalidation). A frame already past its gate when a token changes can still be sent. Socket leases last 150 seconds; the watchdog enforces the lease deadline and closes with 1013 if Redis cannot confirm the lease by then. Token-bucket refusals include `retry in <seconds> s`; 4429 abuse counting starts only after the one-second `RATE_LIMIT_GRACE_SECONDS` grace for continued refusals, so in-flight and reconnect retries inside the grace do not count. REST operation submission, undo, and redo re-check the caller's live session inside the transaction and return 401 if it was revoked or expired.

Map authorization also takes a `FOR KEY SHARE` lock on the user's account row and checks `is_active`, so account deactivation serializes with authorized map access. The cost is that a map read for that user can wait briefly while their login or refresh transaction holds the user row `FOR UPDATE`.

## Consequences

- The access token never needs to appear in the WebSocket URL; the short ticket is hashed at rest and expires or is consumed once.
- Revocation tokens gate outbound content after each token rewrite, with periodic PostgreSQL checks as recovery. A process death between commit and token rewrite is covered only by the 60-second refresh; a message already past the gate can still be sent. Operation application rechecks the live session in PostgreSQL; serialization prevents a write from committing after revocation or expiry has taken effect.
- Redis is required for tickets, socket leases, presence, and channel delivery. Redis or database unavailability during handshake or revalidation closes the connection with 1013; renewal ticket failure is reported to the socket.
- A socket can miss channel-layer broadcasts when it falls behind capacity or expiry; clients use the map version and REST catch-up to recover.
- The Angular app does not yet include map editor screens; the backend realtime endpoint and protocol are implemented.
