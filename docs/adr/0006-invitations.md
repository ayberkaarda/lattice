# ADR 0006: Email invitations bound to an address, issued by the mail task

- **Status:** Accepted
- **Date:** 2026-11-26

## Context

People join a workspace by invitation. Invitation links must not leak through logs or the task broker, must not reveal whether an address has an account, and must stop working if the inviter loses authority.

## Decision

An owner invites an email address as `editor` or `viewer`; owners are appointed only after joining. The request stores a pending invitation (7-day lifetime) and enqueues an email task after commit. The task creates the token, stores only its hash, and sends the link, so the raw token exists only in the email and a retry issues a fresh one. At most one open invitation exists per workspace and address; a newer one revokes the older. Acceptance requires a logged-in user whose email matches the invited address and whose inviter is still an active owner, and runs under the workspace and invitation locks. Every failure of that check returns the same `INVALID_TOKEN` error; existing members are never upgraded.

## Consequences

- Leaked broker messages or logs do not contain usable tokens.
- Invitations are not transferable to another address.
- Inviting works the same for known and unknown addresses, so it cannot be used to probe for accounts.
- Invitations from a demoted or removed owner become unusable without being deleted.
