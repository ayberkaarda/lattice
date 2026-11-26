# ADR 0003: Short-lived access tokens with a rotating refresh cookie bound to a session

- **Status:** Accepted
- **Date:** 2026-11-26

## Context

The web app needs authentication that survives page reloads, limits damage from a stolen token, and can be ended immediately on logout or password change. Tokens kept in script-readable storage are exposed to cross-site scripting; cookies are exposed to cross-site requests.

## Decision

Login creates a database session (`AuthSession`). The client receives a 15-minute JWT access token in the response body, intended to be held in memory only; a 14-day refresh token travels only in an `HttpOnly; Secure; SameSite=Strict` cookie named `__Host-lattice_rt`. Both tokens carry the session id, and every request is checked against the live session, so revocation is immediate. Refresh rotates the token under a row lock. The previous token keeps working for 10 seconds and returns the same successor; any other replay revokes the whole session. The two cookie-authenticated endpoints (refresh and logout) require an allowed `Origin` and the `X-Lattice-CSRF: 1` header. Password change and reset revoke all sessions. Account-level tokens (email verification, password reset) are random, single-use, stored only as SHA-256 hashes, and at most one is open per user and purpose.

## Consequences

- Stolen refresh tokens are detected on reuse and cost the attacker the session.
- Authenticated requests cost one session lookup, in exchange for immediate revocation.
- The cookie works only for same-site deployments where the API and the app share a host or the allowed origins; plain-HTTP development needs the explicit `LATTICE_DEV_INSECURE_COOKIE` option, which production refuses.
- Account writes follow one lock order (user, sessions, tokens) to avoid deadlocks.
