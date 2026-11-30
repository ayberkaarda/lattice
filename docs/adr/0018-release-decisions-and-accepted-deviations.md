# ADR 0018: Release decisions and accepted deviations from the specification

- **Status:** Accepted
- **Date:** 2026-11-30

## Context

Lattice was built from an engineering specification that is not published in this repository. Code comments and documents that cite "specification 2.3" or "section 9" refer to it; its public equivalents are `docs/architecture.md`, `contracts/` and `docs/security-checklist.md`, which reproduces its security checklist. At release, a few points of the shipped code differ from the specification's wording or were left open by it. Reviewers need one record, visible in the repository, of each choice and of the residual risks that were accepted, because the specification itself cannot be amended here.

## Decisions

1. **Error statuses.** `LIMIT_EXCEEDED` is 409, not the 422 the specification's table lists; an oversized request body is 413 from the body cap. Most limits (nodes, links, depth, maps per workspace, export size) depend on the current state of a map or workspace, and the client action is to retry after capacity changes, which is a conflict with state rather than malformed input. Clients key on `reason`, never on the status, and WebSocket rejections carry no status at all. The contract is the reason table in `contracts/ws-protocol.md` and `contracts/openapi.yaml`.
2. **Raw SQL.** Besides the recursive CTEs in `apps/maps/selectors.py` and the constraint DDL in migrations, six constant, parametrised statements are allowed:
   - the membership lookups `FOR SHARE OF m FOR KEY SHARE OF u` (`_MAP_MEMBER_SQL`, `_WORKSPACE_MEMBER_SQL` in `apps/maps/locking.py`);
   - the session `FOR SHARE` read (`apps/accounts/locks.py`);
   - the transaction-local `set_config` timeouts (`common/db.py`);
   - the isolation-level read `current_setting('transaction_isolation')` (`apps/maps/locking.py`);
   - the readiness probe `SELECT 1` (`common/health.py`).

   The ORM cannot express them without stronger locks: `select_for_update()` gives only `UPDATE` or `NO KEY UPDATE`, which would serialize readers that must stay concurrent, cannot mix lock strengths across tables in one statement, and has no transaction-local settings. Replacing them would change the concurrency behaviour that the race tests pin and the lock-order argument in `apps/maps/locking.py`. `backend/tests/security/test_raw_sql.py` pins the list; a new statement needs a change to this ADR in the same pull request.
3. **Account deactivation.** Deactivation is an operator action only: `manage.py deactivate_user <email>`. There is no REST endpoint and no admin site. It is refused with 409 `LAST_OWNER` while the account is the only active owner of a workspace that still has other active members, so a team is never left without someone who can manage it; a workspace with no other active member may lose its owner, because nobody is locked out. The service locks every workspace the user belongs to, in any role (primary-key order), and then the user row, the order that map creation and duplication already use; it takes no workspace lock after the user lock. If the user's memberships changed between the workspace query and the user lock, the transaction is rolled back and retried, at most three times, and then answers 503 `SERVICE_UNAVAILABLE`. Owner checks for leaving, demotion and deactivation count active owners only (ADR 0005).
4. **Bounded transactions.** `LATTICE_DB_LOCK_TIMEOUT_MS` and `LATTICE_DB_STATEMENT_TIMEOUT_MS` (2 s and 5 s, Django settings rather than environment variables) bound every `bounded_atomic` transaction in accounts, workspaces, maps and operations, not only operation transactions. A timeout becomes 503 `SERVICE_UNAVAILABLE`, which the client may retry.
5. **Proxy trust.** Uvicorn trusts `X-Forwarded-*` only from the edge, which has a fixed address (`LATTICE_EDGE_ADDRESS`) on a dedicated Compose network (`LATTICE_EDGE_SUBNET`); `FORWARDED_ALLOW_IPS` is that address, never `*`. Django does not read `X-Forwarded-Proto` itself (`SECURE_PROXY_SSL_HEADER` is unset), because it would accept the raw header from any peer. The same setting is used by the production stack and the test stack, so CI exercises it, and `deploy/nginx/check_edge.py` checks that a forged `X-Forwarded-Proto` sent straight to the backend is still redirected to HTTPS. The production stack publishes no backend port.
6. **Frame-time gate on hosted runners.** The main-thread work budget (p95 at most 16 ms per frame during pan and zoom) is a hard gate on every runner. The frame delivery checks (dropped frames, delivered-frame p95) are enforced locally and on self-hosted runners and only reported on GitHub-hosted runners: there the same commit dropped 2 to 24 % of frames and a different delivery check failed on each run, while work p95 stayed at 7 to 14 ms. `E2E_FRAME_DELIVERY=enforce` makes them hard again. The measurements are in `docs/performance.md`, "Frame delivery on hosted runners".
7. **Accepted residuals.**
   - *Extra refresh after a lost hand-over marker (P5-AUTH-05).* If the only tab that knew of a refresh closes before any other tab received it, the next lock holder refreshes once more; the server's grace window absorbs it (ADR 0003, ADR 0010).
   - *Offline confirmation of an adopted session (P5-AUTH-R2-01).* A tab that adopts a session from another tab keeps it when its `GET /auth/me/` confirmation fails for a transient reason; the server still authorizes every request, and a 401 refreshes or signs out (ADR 0010).
   - *Partial link restore after separate undos.* When two users delete the two ends of a link and undo separately, each restore revives only rows carrying its own deletion marker, so the link stays deleted (`contracts/ws-protocol.md`, "Deletion and restoration"; README "Known limitations").

## Topics recorded elsewhere

- **No CRDT or operational transform** is argued in ADR 0011: one authority per map, per-field preconditions and canonical results keep conflict behaviour explainable and testable, at the cost of needing the server to make progress.
- **Channels for realtime.** The WebSocket consumer is a Django Channels consumer in the same ASGI application (ADR 0002), with Redis as channel layer. Socket submissions use the same validation and operation service as REST, so there is one write path and one authorization model (ADR 0015).
- **SVG instead of a `<canvas>` renderer** (ADR 0017): SVG gives crisp zoom, per-node DOM hooks for hit-testing and focus, attributes that the allowlists control under a strict CSP, and a direct source for the PNG export; viewport culling and a low-zoom level of detail keep it within the frame budget. A canvas renderer would need its own hit-testing, focus handling and export path.

## Consequences

- Item 17 of `docs/security-checklist.md` counts as verified on the strength of decision 2.
- Any later change to these points amends this ADR in the same pull request.
- Operators keep the edge subnet free on the host; `LATTICE_EDGE_SUBNET` and `LATTICE_EDGE_ADDRESS` override it on a clash (`docs/operations.md`).
- Hosted CI can no longer fail on frame delivery alone; a regression there shows up as a warning in the job summary, and the work gate still fails the build.
