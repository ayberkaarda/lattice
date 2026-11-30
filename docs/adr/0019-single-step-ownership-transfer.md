# ADR 0019: Single-step ownership transfer

- **Status:** Accepted
- **Date:** 2026-11-30

## Context

[ADR 0005](0005-workspace-ownership.md) stores ownership as owner memberships and protects the last owner with a lock and a deferred trigger. It left handover as two separate steps: an owner promotes another member, then demotes themselves or leaves. Between the two requests the workspace has two owners, and if the second never comes the previous owner keeps full control. Each step is a separate request that can fail or be repeated on its own, and the user has to know the order.

## Decision

`POST /api/v1/workspaces/{slug}/ownership-transfer/` performs the handover as one action. The body names the recipient (`user_id`) and the role the caller keeps (`own_role`, `editor` by default or `viewer`). The response contains both memberships, `owner` and `previous_owner`.

- The caller must be an active owner of a live workspace; other members get 403 and non-members 404, as for the other member endpoints.
- The recipient must be a member of the workspace and an active user, and must not be the caller. A recipient who is already an owner is accepted; the result is the same, with the caller demoted.
- The caller never leaves in the same step. Leaving stays a separate action, so a mistaken transfer can be undone by the new owner.
- `owner` is not a valid `own_role`: that would be a plain promotion, which the member role update already covers.
- One transaction takes the workspace lock, re-checks the caller's role under it, promotes the recipient and then demotes the caller. Promotion comes first so the deferred last-owner trigger, which runs at commit, only ever sees a state with an owner (ADR 0005). Concurrent membership writes serialise on the same lock, and waits are bounded like everywhere else (503 on timeout).
- Refusals: a recipient who is not a member is 404, an inactive user 409 `INACTIVE_USER`, and a transfer to oneself or `own_role: owner` 422 `INVALID_PAYLOAD`.
- The service locks the workspace, then the caller's membership (re-checking the owner role), then the recipient's. There is no dedicated throttle; member writes have none.
- After commit both users get the membership-changed revocation. Their live sockets re-read their authorization and are downgraded or closed accordingly ([ADR 0015](0015-realtime-tickets-and-revocation.md)).

## Alternatives considered

- **Fixed editor role for the previous owner.** Simpler, but a previous owner who should only read afterwards would need a second request.
- **Transfer and leave in one step.** Removes the previous owner at once, but makes a wrong recipient hard to correct and mixes two different actions.
- **An owner column.** Would make a transfer a single update, but it was rejected in ADR 0005 because shared ownership and the database-level guarantee become awkward.

## Consequences

- Handover is atomic: at every point other transactions can see, the workspace has an owner, and either both roles change or neither does.
- The endpoint is another membership write, so it serialises per workspace with the others.
- Two owners transferring to each other at the same time are serialised by the workspace lock: both succeed in turn and exactly one owner remains.
- Choosing `viewer` lets an owner hand a workspace over and keep read access without remaining able to change it.
- A deactivated user cannot receive ownership; reactivating or choosing another member is the way forward.
