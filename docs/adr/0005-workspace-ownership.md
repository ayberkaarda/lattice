# ADR 0005: Ownership is a set of owner memberships guarded by a lock and a trigger

- **Status:** Accepted
- **Date:** 2026-11-26

## Context

A workspace must always have someone who can manage it, several people may share ownership, and members change concurrently. A single owner column would make shared ownership and handover awkward. A check in application code alone can be raced by two simultaneous demotions.

## Decision

Store roles (`owner`, `editor`, `viewer`) on memberships; there is no owner column, so owners are the memberships with role `owner`. Every change to membership locks the workspace row first and re-checks the actor's role under that lock; the last owner can neither be demoted, removed, nor leave (`LAST_OWNER`). A deferred PostgreSQL constraint trigger rejects any commit that would leave an existing workspace without an owner, and takes the same workspace row lock, so concurrent demotions of different owners serialise. Owner checks count active owners only: the last active owner cannot leave, be demoted or be deactivated while other active members remain, and an inactive owner can be demoted or removed by an active owner (ADR 0018). Non-members receive 404 so a workspace's existence is not revealed.

## Consequences

- Ownership can be shared and handed over without special cases.
- The rule holds even for writes that bypass the services, at the cost of PostgreSQL-specific migrations.
- All membership writes serialise per workspace, which is acceptable for low-frequency administrative changes.
