# Architecture

## Current state

Lattice is a monorepo containing a Django backend, an Angular frontend, service definitions, and API contract tooling. The backend implements accounts (authentication and sessions), workspaces (members, roles, invitations), and mind maps with an append-only operation log, undo and redo, exports, and realtime map collaboration, behind a REST API under `/api/v1/`, plus a WebSocket endpoint and health endpoints. The Angular app provides the screens for accounts and workspaces (sign-in, registration, email verification, password reset, account settings, workspaces, members, invitations), served in the test and production stacks by an nginx edge; and a map editor: a workspace's maps are listed in its overview, and each opens in a realtime SVG canvas with inline editing, keyboard shortcuts, collaborators' presence, history, a command palette, an accessible outline, and PNG, Markdown, and JSON export.

Production runs from `compose.prod.yaml`; deployment, backup, restore and rollback are described in [operations.md](operations.md). Section references in code comments and documents (for example "specification 2.3" or "section 9") point to the unpublished engineering specification Lattice was built from; its public equivalents are this document, `contracts/` and [security-checklist.md](security-checklist.md), which reproduces section 9. Where the code differs from the specification, [ADR 0018](adr/0018-release-decisions-and-accepted-deviations.md) records it.

## Components

- **Backend (`backend/`)** — Django configured for ASGI and served by Uvicorn. Settings are layered (`dev`, `prod`, `test`) on a shared base that loads and validates runtime configuration from `LATTICE_*` environment variables (or the root `.env`); query options on the database and Redis URLs are checked against an allowlist. PostgreSQL is the database; Redis is the Celery broker and the store for rate-limit counters. Root URL routes expose `/healthz` (liveness, touches no dependency), `/readyz` (checks PostgreSQL and Redis, returning 503 if either fails), `/api/v1/auth/` (accounts) and `/api/v1/` (workspaces). The container image's `HEALTHCHECK` runs `python -m common.healthcheck`, a standard-library probe.
- **Background workers** — Celery (`backend/config/celery.py`) with Redis as broker. Tasks acknowledge after running and are re-delivered if a worker is lost. They send email (verification, account-exists notice, password reset, invitations) and, from the `beat` scheduler, run hourly cleanup of expired account tokens and sessions and of stale invitations. Tasks are enqueued only after the surrounding transaction commits.
- **Frontend (`frontend/`)** — an Angular single-page app (see Frontend below), served locally by the development server and its proxy, and in the test and production stacks by the edge.
- **Edge (`deploy/nginx/`, `frontend/Dockerfile`)** — nginx serves the production build and proxies the backend on one origin (see Edge below).
- **Service stacks** — `compose.yaml` starts PostgreSQL, Redis, and Mailpit by default. The `app` profile (used by the task runner) adds `migrate` (one-shot migrations), `backend`, `worker`, and `beat`. `compose.test.yaml` defines a separate ephemeral test stack (in-memory data) with distinct host ports. It also runs the whole application (`migrate`, `backend`, `worker`, `beat`, `edge`) with production settings behind a self-signed HTTPS edge; the task runner's backend tests use its PostgreSQL and Redis services. `compose.prod.yaml` is the production stack (edge, backend with Uvicorn workers, worker, beat, PostgreSQL, Redis), described in [operations.md](operations.md).
- **Contracts and code generation** — `contracts/openapi.yaml` is the OpenAPI 3.1 contract, generated from the backend with drf-spectacular. `tools/codegen/` generates TypeScript API types from it into `frontend/src/app/core/http/api.types.ts`. CI fails if the committed output differs from a fresh generation.

## Backend structure

- `apps/accounts` — users, authentication sessions, one-time account tokens, login, password flows, profile.
- `apps/workspaces` — workspaces, memberships, invitations, and the role/action matrix.
- `apps/maps` — maps, nodes, links, per-user view state, sibling ordering, locking, limits, the consistent snapshot, and the demo seed.
- `apps/operations` — the operation log: contract models (`schemas.py`), the service that applies, logs and replays operations, the per-kind applier, inverses, and undo and redo.
- `apps/exports` — Markdown and JSON map exports.
- `common/` — code shared by apps: Problem Details errors, keyset pagination, the ASGI body-size limit, email sending, typed Celery helpers, health endpoints, logging.
- `config/` — settings, URL routing, ASGI entry point, Celery application.

Each app follows one pattern. Views and serializers handle HTTP only. `selectors.py` holds read queries, scoped to the caller. `services.py` (plus `sessions.py` and `tokens.py` in accounts) holds every write, inside `transaction.atomic()`, and raises domain exceptions (`common/exceptions.py`) that do not depend on DRF or Django HTTP classes. Models stay thin and carry the database constraints.

## Authentication model

- **Credentials.** Email (case-insensitive, unique) and password. Passwords are hashed with Argon2 and must pass Django's validators with a minimum length of 12. Users are deactivated, never deleted. Accounts are deactivated by an operator with `manage.py deactivate_user <email>`; it is refused (409 `LAST_OWNER`) while the account is the only active owner of a workspace with other active members. There is no self-service or REST path for it. Deactivation locks every workspace the user belongs to (any role, primary-key order) and then the user row; if the user's memberships changed in between, it retries up to three times and then answers 503 `SERVICE_UNAVAILABLE`.
- **Tokens.** Login returns a short-lived access token (15 minutes, JWT, `Authorization: Bearer`) in the response body and sets a refresh token (14 days) in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie named `__Host-lattice_rt` with `Path=/` and no `Domain`. The `__Host-` prefix stops sibling sites from planting or overwriting it. With `LATTICE_DEV_INSECURE_COOKIE` the development settings use a non-`Secure` cookie named `lattice_rt_dev`; production refuses that option.
- **Sessions.** Every login creates an `AuthSession`, the family of refresh tokens descending from it. Access and refresh tokens carry the session id, and the access-token authenticator checks that the session is live and the user active on every request, so logout, password change, and password reset take effect immediately.
- **Rotation and reuse.** `POST /api/v1/auth/refresh/` rotates the refresh token under a row lock. The immediately previous token stays valid for a 10 second grace window and returns the same successor, which recovers from a lost response. Replaying any other older token is treated as theft: the whole session is revoked. A failed refresh clears the cookie.
- **CSRF.** Refresh and logout are the only cookie-authenticated endpoints. They require an `Origin` header listed in `LATTICE_ALLOWED_ORIGINS` and the custom header `X-Lattice-CSRF: 1`; otherwise they answer 403 `CSRF_FAILED`. All other endpoints use the bearer token, which the browser does not attach on its own.
- **Account tokens.** Email verification (24 hours) and password reset (1 hour) use random single-use tokens. Only their SHA-256 hash is stored, a user has at most one open token per purpose (a new one revokes the previous), and the raw token exists only in the email. A password change or reset revokes the user's sessions.
- **No account enumeration.** Registration and password-reset request answer the same way whether or not the address has an account (an existing account gets a notice email instead). Login runs the password hasher for unknown addresses.
- **Verification gate.** Creating a workspace requires a verified email address (403 `EMAIL_NOT_VERIFIED` otherwise).
- **Lock order.** Account writes lock the user row first, then the user's sessions, then the user's tokens, so concurrent password changes, refreshes, and token issuance wait instead of deadlocking.

## Rate limiting

Throttles are DRF throttle classes whose admission is a single Lua script over a Redis sorted set per key (a sliding window), so parallel requests cannot all pass on the last slot. Rates live in `DEFAULT_THROTTLE_RATES` in `config/settings/base.py`; email-keyed throttles use a hash of the normalised address. Exceeding a limit returns 429 `RATE_LIMITED` with a `Retry-After` header.

| Scope | Rate | Keyed by |
| --- | --- | --- |
| `login_ip`, `login_email` | 10 and 5 per 15 minutes | client address, email |
| `register` | 10 per hour | client address |
| `verify_resend` | 5 per hour | user |
| `password_reset_ip`, `password_reset_email` | 10 and 5 per hour | client address, email |
| `token_confirm` | 30 per hour | client address |
| `password_change` | 10 per hour | user |
| `invitation` (sending) | 30 per hour | user |
| `invitation_accept` | 30 per hour | user |
| `operations` (submit, undo, redo) | 50 per 2 seconds | user |
| `map_duplicate` | 30 per hour | user |
| `map_export` | 60 per 10 minutes | user (plus at most `LATTICE_MAX_CONCURRENT_EXPORTS` exports in progress) |

The client address comes from Uvicorn's proxy-header handling (`--proxy-headers`); DRF itself does not read `X-Forwarded-For`.

## Request body limit

`common/asgi.py` wraps the Django ASGI application and rejects bodies larger than 256 KiB (`DATA_UPLOAD_MAX_MEMORY_SIZE`) with 413 before Django buffers them. A declared `Content-Length` over the cap is refused without reading anything; streamed bodies are counted and cut off at the cap. A malformed `Content-Length` gets 400.

## Errors

Every error response is RFC 9457 Problem Details (`application/problem+json`) with `type` (`urn:lattice:problem:...`), `title`, `status`, `detail`, `reason`, `instance`, and, for validation failures, `errors`. `reason` is a stable machine-readable code (for example `INVALID_PAYLOAD`, `LAST_OWNER`, `ALREADY_MEMBER`, `RATE_LIMITED`, `CSRF_FAILED`). Services raise domain exceptions; one DRF exception handler maps them and framework errors to this shape. An exhausted database connection pool answers 503 `SERVICE_UNAVAILABLE`, like a lock or statement timeout, so the client may retry; other database errors stay an opaque 500.

## Pagination

List endpoints use keyset pagination: `?cursor=` (opaque), `?page_size=` (default 50, at most 500), and an allowlisted `?ordering=` per endpoint. The cursor encodes the last row's `(ordering value, id)` pair and the next page is selected with a lexicographic comparison, with `id` as tiebreaker, so every row is visited exactly once even when many rows share a value. Responses are `{next, previous, results}`. Unsupported ordering fields and malformed cursors are rejected with `INVALID_PAYLOAD`.

## Workspaces

- **Roles.** `owner`, `editor`, `viewer`. There is no owner column: ownership is the set of memberships with role `owner`.
- **Privacy.** A workspace is addressed by its immutable slug. Non-members get 404, the same as for a workspace that does not exist; members whose role does not allow an action get 403 `FORBIDDEN`.
- **Role/action matrix** (`apps/workspaces/permissions.py`) for workspace management; map actions are in Maps and operations below.

| Action | Owner | Editor | Viewer |
| --- | :---: | :---: | :---: |
| Read workspace, members, invitations | yes | yes | yes |
| Rename workspace | yes | no | no |
| Delete workspace | yes | no | no |
| Manage members (invite, revoke invitation, change a role, remove another member) | yes | no | no |
| Transfer ownership | yes | no | no |
| Leave workspace (remove self) | yes | yes | yes |

- **Invitation flow.** An owner invites an email address as `editor` or `viewer` (`POST /api/v1/workspaces/{slug}/invitations/`). The request does the same work whether or not the address has an account. A newer invitation for the same address replaces the open one. The email task creates the token (so a raw token never passes through the broker), stores only its hash, and mails a link built from `LATTICE_FRONTEND_URL`; invitations expire after 7 days. The invitee, logged in, posts the token to `POST /api/v1/invitations/accept/`. Acceptance locks the workspace and the invitation, and requires that the invitation is pending, unexpired, addressed to the caller's email, and issued by someone who is still an active owner; then it creates the membership and marks the invitation used in one transaction. These failures all look the same (`INVALID_TOKEN`). An existing member is never upgraded (`ALREADY_MEMBER`), and a retry by the user who accepted returns the existing membership. Owners are appointed afterwards by changing a member's role.
- **Last-owner rule.** A workspace always keeps at least one owner. The service layer enforces it under a lock on the workspace row (`LAST_OWNER`, 409) for role changes, removals, and leaving. A deferred constraint trigger in PostgreSQL is the backstop: it rejects any commit that would leave an existing workspace without an owner, and it takes the workspace row lock itself so that two sessions demoting different owners concurrently cannot both commit. Deleting the workspace is allowed. A second trigger makes the slug immutable.
- **Lock order.** Every membership change locks the workspace row first, then the invitation, then membership rows, and re-checks the actor's role and active account under that lock, so a demotion committed a moment earlier is honoured, and a request authenticated just before its user was deactivated is answered 404 like a non-member's. Map locks come after all of these; the global order is in Maps and operations below.

## Maps and operations

A **map** belongs to one workspace and is a tree of **nodes** with one root, plus directed cross-**links** between nodes. All content changes go through the operation log; map metadata (title, archive state) and each user's private view state do not.

### Roles and access

| Action | Owner | Editor | Viewer |
| --- | :---: | :---: | :---: |
| Read maps, snapshot, operation log, exports | yes | yes | yes |
| Create, rename, duplicate a map | yes | yes | no |
| Submit operations, undo, redo | yes | yes | no |
| Archive and unarchive a map | yes | no | no |
| Own view state (collapsed nodes) | yes | yes | yes |

Non-members, and everyone for an unknown or malformed map id, get 404; members without the role get 403. An archived map rejects new operations and renames with 409 `MAP_ARCHIVED` and drops every member's view state; reads, exports, copies, and idempotent replays still work.

### Data model and database invariants

- `Map` has a title, a `version` (the `seq` of its latest operation, 0 for a new map), `settings` (a JSON object), and an optional `archived_at`.
- `Node` has `parent`, a `position` key among its siblings, `text`, `style`, a `version`, soft-deletion markers (`deleted_at`, `deleted_by_seq`), and server-only bookkeeping: `last_seq` (the latest operation that touched the row) and last-writer stamps per field.
- `Link` has `source`, `target`, an optional `label`, the same version, deletion markers, and a label stamp.
- `Operation` is the append-only log: `seq`, actor, `kind`, `payload`, the stored `inverse`, `undo_of_seq` / `redo_of_seq`, the submission identity (`client_id`, `client_seq`) and a hash of the request, the canonical `result`, and a server-only preimage (previous values and stamps).

PostgreSQL enforces what the services must also check: one root per map (a partial unique index plus a deferred constraint trigger that rejects a commit leaving a map without one, and a trigger that stops the root from changing or a node from changing maps); composite foreign keys that keep a node's parent, a link's endpoints and a view-state row's node inside the same map; unique sibling positions among live children, canonical position keys, a root that is never deleted, unique live directed link pairs and no self-links, paired deletion markers, JSON objects that never hold `null`, unique `(map, seq)`, unique `(map, actor, client_id, client_seq)`, at most one undo per target and one redo per undo, and a log that rows cannot be updated or removed from except together with their map.

### Operation log, `seq`, and versions

Every accepted operation, including undo and redo, gets `seq = map.version + 1` under the map lock and bumps `map.version`; rejected requests and idempotent replays add nothing, so a map's log is gap-free and `version` is the cursor clients synchronise on. A node or link `version` starts at 1 and increases by one for every write to that row, including deletion, restoration, and a sibling position rewrite, and never goes back (undo moves it forward). A snapshot (`GET maps/{map_id}/snapshot/`) returns live rows only and a `version` that is exactly the last operation they reflect. Catch-up (`?since=`) returns later operations and answers 410 `STALE_MAP` when the client is more than 2000 operations behind; history (`?before=`) pages backwards. The operation shapes, results, reasons, and a client reconciliation algorithm are specified in `contracts/ws-protocol.md`; the JSON Schemas in `contracts/shared-types/` are exported from the Pydantic models in `backend/apps/operations/schemas.py` and the frontend types and validators are generated from them.

Committed operations are handed to a delivery extension point after commit. The configured sink (`apps.realtime.broadcast.ChannelLayerSink`) sends them to the map's channel group, which broadcasts them to every member's socket (see Realtime); a client that misses one recovers it by catch-up.

### Concurrency: server-authoritative and per field

There is no CRDT or operational transform. The server applies each operation to the current state under a single lock per map and answers with the canonical result.

- Text and link labels: the client sends `prev_version`, and a mismatch is 409 `VERSION_CONFLICT` with the current row state.
- Style keys and settings keys: merge patches (RFC 7396); the last writer wins per key, in server order, and unrelated keys survive.
- Move: no version check; the requested placement is applied to the current tree. Cycles, deleted parents, depth, and anchors are validated against current state.
- Delete: carries the `base_seq` the user saw and fails with 409 `SUBTREE_CHANGED` if any live node of the subtree or live link touching it changed after it.
- Create: no precondition; the client chooses the id, so retries are safe.

Sibling order uses base-62 fractional keys; clients send `after_id` (the sibling to insert after, or null for first) and the server assigns the key, rebalancing the siblings inside the same transaction when a key would grow past 64 characters. Rebalanced siblings are reported in the result.

### Idempotency and client-supplied ids

A request is identified by `(map, actor, client_id, client_seq)` and a hash of its content. Resubmitting identical content returns the stored operation with 200 and does nothing else; different content under the same identity is 409 `IDEMPOTENCY_MISMATCH`. New node and link ids are chosen by the client as UUIDv7 and must be fresh: the embedded time may be at most 24 hours old and 5 minutes ahead, otherwise (and for any id already in use anywhere) the answer is one identical 422 `INVALID_PAYLOAD`, so a rejection does not say whether an id was stale or occupied. Within the window, occupancy of an id the caller already knows remains observable; this is an accepted residual risk (see ADR 0014). An accepted create still replays after the window, while a create that was never accepted and has become older than the window must be re-minted by the client.

### Deletion, restoration, and ownership

Deletion is soft. `node.delete` marks the live subtree and every live link touching it with its own `seq`. Restoration (only through undo and redo) revives exactly the rows carrying that marker, places the subtree root after its recorded sibling (first if that is gone), and leaves links whose endpoint is gone or whose directed pair is taken deleted (reported as skipped). Each restore revives only links carrying its own deletion marker, so when two users delete the two ends of a link and undo separately, the second undo does not revive the link the first one skipped. A restore's inverse, and the inverse of a create, delete the subtree again, but only if the live subtree and live incident links are exactly the rows that operation brought to life; anything added since gives `SUBTREE_CHANGED`, so undo never removes another member's work.

Ownership changes hands in one step through `POST /api/v1/workspaces/{slug}/ownership-transfer/` with `user_id` and an optional `own_role` (`editor`, the default, or `viewer`). An active owner of a live workspace names another active member; the service locks the workspace, then the caller's membership (re-checking the owner role), then the recipient's, promotes the recipient and then demotes the caller in one transaction, so the deferred last-owner trigger sees an owner at commit. A recipient who is already an owner is accepted. A non-member recipient is 404, an inactive one 409 `INACTIVE_USER`, and a self-transfer or `own_role: owner` 422 `INVALID_PAYLOAD`. The caller does not leave, and both users' sockets are revoked after commit. The response holds `owner` and `previous_owner`. See ADR 0019.

### Undo and redo from the log

Nothing is stored for undo beyond the log. Each operation records its inverse and the preimage of the fields it wrote. Undo takes the actor's newest operation among their latest 100 normal and redo operations that no undo references; the client states the `expected_target_seq` it believes that is, and a difference is 409 `UNDO_CONFLICT` with `TARGET_CHANGED`. Redo takes the actor's newest undo issued after their last normal operation and not yet redone, so a new edit clears the redo chain. Before applying the inverse, the server checks that every field the target wrote still carries the stamp the target left (for a created or restored node this includes every style key, also keys that were absent then); otherwise it answers `UNDO_CONFLICT` with `FIELD_CHANGED` (or another sub-reason such as `SUBTREE_CHANGED`, `PARENT_DELETED`, `CYCLE`, `INVALID_ANCHOR`, `LIMIT_EXCEEDED`). A successful undo is a new operation with `undo_of_seq`, which reinstates the previous stamps so that consecutive undos work.

### Lock order

Every transaction takes its locks in one global order, which makes concurrent requests wait instead of deadlock:

1. accounts: user, then the user's auth sessions, then account tokens;
2. workspaces: workspace, then invitation, then membership;
3. maps: map row, then nodes, links, view state, and the operation log.

Workspace-level locks always come before map-level locks. Map writers and authorized map readers share-lock the actor's own membership row and re-check the role there, then lock the map row; membership removal or a role change locks that membership exclusively, so it waits for requests in flight and later requests see the change. Creating a map locks the workspace first (to count its maps) and then the membership. Duplicating a map normally reads the source and then creates the copy in its own transaction. When duplication is called inside a caller's transaction, the source membership share would outlive the read and precede the destination workspace lock, reversing the order; in that case every workspace involved (source and destination) is locked first, in primary-key order. Deleting a workspace locks the workspace, every membership, and every map, each in primary-key order, before deleting anything. Lock waits time out after 2 seconds and statements after 5 seconds in every bounded transaction (`common/db.py`); timeouts, deadlocks, and serialization aborts become 503 `SERVICE_UNAVAILABLE` and the request can be retried.

### Consistent authorized reads

Every map read (map list and detail, snapshot, view state, operation catch-up and history, duplicate, and export) reads inside one `REPEATABLE READ` transaction (or, inside a caller's `READ COMMITTED` transaction, with the map row locked) and checks the caller's membership inside that same transaction, with the membership row share-locked until the read ends. The returned `version`, nodes, and links therefore belong together, and content written after a member lost access is never returned. A read that loses a lock race or exceeds the lock timeout answers 503 `SERVICE_UNAVAILABLE` and can be retried.

Map authorization also key-share-locks the user's account row and checks `is_active`, so account deactivation serializes with authorized map access. A map read can wait briefly while that user's login or refresh transaction holds the user row for update.

### Exports

`GET maps/{map_id}/export/?kind=markdown` or `?kind=json` renders the complete live tree of one consistent snapshot, ignoring per-user collapse, and returns it as an attachment. Markdown is a titled nested bullet list with every cross-link appended to its source as an arrow to the target text (and the label in parentheses); all user text is escaped so it cannot form other Markdown or HTML. JSON is the snapshot plus metadata: `schema_version`, `exported_at`, `map_id`, `title`, `version`, `settings`, `nodes`, `links`. `schema_version` is 1 and changes only when an existing member is removed, renamed, or changes type or meaning; adding an optional member keeps the version, so readers must ignore unknown members. The document is streamed with an exact `Content-Length`: it is rendered once to measure its size and again to send it, so no byte is sent before the size is known. If the document would exceed the output budget (`LATTICE_MAX_EXPORT_BYTES`, default 64 MiB), or the map holds more live rows than the configured limits (possible only after a limit was lowered), the export is refused with 409 `LIMIT_EXCEEDED` (`limit` is `MAX_EXPORT_BYTES` for the byte budget) before any byte is sent. Each user may have at most `LATTICE_MAX_CONCURRENT_EXPORTS` (default 2) exports in progress, counted in Redis with slots that expire after 300 seconds if never released; a further request gets 429 `RATE_LIMITED`, and exports answer 503 when Redis is unavailable. Exports are also throttled per user (60 per 10 minutes). In Markdown, line breaks and tabs become spaces, and control characters (C0, DEL, C1) and bidirectional embedding, override and isolate characters are dropped before ASCII punctuation is backslash-escaped.

### Duplicating a map

`POST maps/{map_id}/duplicate/` copies the live nodes and links of one consistent snapshot into a new map, optionally in another workspace where the caller may also write maps. The copy has new ids, the same sibling keys, settings, text, and styles, every row at version 1, version 0, an empty operation log, no tombstones, and no view state. The source's history is not copied, so the baseline of the copy is its content at the time of the copy. It is subject to the node, link, depth, and maps-per-workspace limits and is throttled per user.

### Limits

Configured through `LATTICE_MAX_*` variables (see the README) and read on every request: live nodes per map, tree depth including the root, live links per map, maps per workspace (archived included), node text length, link label length, and the byte sizes of a node's style and of map settings. Text, label, style, and settings limits can only be lowered below their fixed contract ceilings. Exceeding one gives 409 `LIMIT_EXCEEDED` with `limit` and `maximum`. Exports have their own bounds: `LATTICE_MAX_EXPORT_BYTES` (output size, default 67108864, allowed 1 MiB to 1 GiB) and `LATTICE_MAX_CONCURRENT_EXPORTS` (exports in progress per user, default 2, allowed 1 to 20). Related fixed bounds: request body 256 KiB, operation POST throttle of 50 requests per 2 seconds per user, map duplication 30 per hour, export 60 per 10 minutes, 2000 operations of catch-up, 500 operations per page.

## Realtime

Authenticated map members request a 30-second, single-use ticket from `POST /api/v1/realtime/tickets/`. The 256-bit ticket is stored in Redis by SHA-256 hash and bound to its user, auth session, and map. `/ws/maps/{map_id}/?ticket=...` accepts only one `Origin` exactly listed in `LATTICE_ALLOWED_ORIGINS`; the check runs before routing and refuses missing, repeated, `null`, or unlisted origins. Ticket consumption uses Redis `GETDEL`. The consumer then checks the live account and session, map membership, archive state, and version in PostgreSQL.

The socket sends `hello` with its connection id, map version, role, and presence snapshot. It supports `ping`/`pong`, `auth.renew` with a replacement ticket, operation submissions and canonical broadcasts, and presence updates. Renewal is bound to the same user, auth session, and map; refresh rotation retains the session id, and sockets close at session expiry or the 15-minute renewal deadline. Operation submissions use the same validation and operation service as REST, which rechecks session revocation and expiry in PostgreSQL when applying each operation. Each successful operation is broadcast to map members after its transaction commits. WebSocket frames are limited to 64 KiB, control frames have a per-connection budget, idle connections close after 60 seconds, and at most 10 simultaneous connections per user are allowed by default. Socket leases expire after 150 seconds and refresh during revalidation, recovering slots after worker crashes.

Presence is stored per connection in Redis with a 30-second field expiry refreshed by updates and pings; stale connections therefore disappear without a sweeper. Cursor state is broadcast but not stored. Per-user and per-map revocation tokens are opaque random values rewritten on each revocation. A missing token is unknown and forces a PostgreSQL re-read; every content frame, including `hello`, passes its authorization gate immediately before sending. Hello is rebuilt after an authorization re-read, and three changing re-reads close the socket with 1013. A process death between commit and token rewrite is covered only by the 60-second refresh; a frame already past its gate can still be sent. The socket measures its 150-second lease from before each acquire or refresh call, conservatively relative to Redis expiry. The watchdog closes with 1013 if confirmation arrives after the deadline; the authorization gate rechecks the lease after its awaits, and submissions and presence relays recheck before applying or forwarding. Rate-limit responses include a retry delay; refusals within one second of the first refusal do not count toward the 4429 abuse close. A refusal run ends only after no refusal for one second and after the advertised retry time has passed; admitted operations do not end or restart it. REST submit, undo, and redo re-check the live session in their transaction and return 401 after revocation or expiry. Channel-layer messages have capacity and expiry bounds; clients recover missed operation broadcasts using the map version and REST catch-up.

The edge and development proxy forward `/ws` to the ASGI backend. The map editor connects through `MapSocketService` (see Frontend). See [ADR 0015](adr/0015-realtime-tickets-and-revocation.md) for ticket and revocation decisions and [ADR 0016](adr/0016-shared-token-bucket.md) for shared operation and presence limits.

Every accounts and workspace transaction uses bounded lock and statement timeouts from `backend/common/db.py`; if a row stays busy or a statement times out, the request returns 503 `SERVICE_UNAVAILABLE`.

Operation submissions, undo, and redo share an atomic Redis token bucket per user across REST and WebSocket (20 per second, burst 50 by default); WebSocket submissions also use a per-connection bucket. Presence updates use a separate per-connection bucket (10 per second, burst 10). Redis failures fail closed for operations.

## API endpoints

All paths are under `/api/v1/`; the authoritative description is `contracts/openapi.yaml`.

| Method and path | Purpose |
| --- | --- |
| `POST auth/register/` | Create an account (202, same answer for existing addresses) |
| `POST auth/verify-email/` | Confirm an email address |
| `POST auth/verify-email/resend/` | Send a new verification email |
| `POST auth/login/` | Start a session |
| `POST auth/refresh/` | Rotate the refresh cookie, return an access token |
| `POST auth/logout/` | End the session and clear the cookie |
| `GET`, `PATCH auth/me/` | Read or update the profile |
| `POST auth/password-reset/request/`, `POST auth/password-reset/confirm/` | Reset a forgotten password |
| `POST auth/password/change/` | Change the password |
| `GET`, `POST workspaces/` | List own workspaces, create one |
| `GET`, `PATCH`, `DELETE workspaces/{slug}/` | Read, rename, delete |
| `GET workspaces/{slug}/members/` | List members |
| `PATCH`, `DELETE workspaces/{slug}/members/{user_id}/` | Change a role, remove a member or leave |
| `POST workspaces/{slug}/ownership-transfer/` | Make another active member an owner and demote the caller (owners) |
| `GET`, `POST workspaces/{slug}/invitations/` | List, send invitations |
| `DELETE workspaces/{slug}/invitations/{invitation_id}/` | Revoke an invitation |
| `POST invitations/accept/` | Accept an invitation |
| `GET`, `POST workspaces/{slug}/maps/` | List maps (`search`, `archived`, `ordering` by `updated_at`, `created_at`, `title`), create a map |
| `GET`, `PATCH maps/{map_id}/` | Read a map, rename it |
| `POST maps/{map_id}/archive/`, `POST maps/{map_id}/unarchive/` | Archive, unarchive |
| `POST maps/{map_id}/duplicate/` | Copy the live content into a new map |
| `GET maps/{map_id}/snapshot/` | Version, settings, live nodes and links from one consistent state |
| `GET`, `POST maps/{map_id}/operations/` | Catch up (`since`) or page history (`before`), submit an operation |
| `POST maps/{map_id}/undo/`, `POST maps/{map_id}/redo/` | Undo, redo |
| `GET maps/{map_id}/export/` | Download as Markdown or JSON (`kind`) |
| `GET maps/{map_id}/view-state/` | The caller's collapsed nodes |
| `PUT`, `DELETE maps/{map_id}/view-state/nodes/{node_id}/` | Set or clear the caller's collapsed flag for a node |

## Frontend

Source lives in `frontend/src/app`:

- `core/config` loads `config.json` (`API_URL`, `WS_URL`) at start, so one build runs behind any proxy.
- `core/http` is the API layer: typed clients per resource, the generated `api.types.ts`, an interceptor that attaches the bearer token to requests for the API origin only, an interceptor that maps every failure to a typed `ApiError` (Problem Details with `reason`) and retries safe requests on retryable errors, and runtime response guards.
- `core/auth` is the session layer (below).
- `shared/ui` is the UI kit, `shared/theme` the theme service, `shell` the header and menus.
- `features/auth` and `features/workspaces` hold the screens. Server state, loading, error, and paging state live in signal stores (`@ngrx/signals`); components read signals. `features/workspaces/roles.ts` mirrors the server's role/action matrix to hide or disable actions; the server stays the authority.
- `features/map-editor` and `features/export` hold the map editor (below). `core/ws` is the realtime socket client.
- Every page is lazy-loaded. User-visible strings use `$localize` with explicit ids; the source locale is `en`.

### Map editor

The editor is one lazy route. `provideMapEditor()` scopes a `MapSocketService`, the data ports, `ViewStateStore`, and `MapStore` to the page, so leaving the map closes the socket. The reasoning behind the client model and the canvas is in ADR 0017.

- **Store, queue, and reducer.** `MapStore` (`@ngrx/signals`) keeps the canonical document (the last server-confirmed state) and the pending local intents. `OpsQueue` is a framework-free class that sends one submission at a time, fills in `prev_version` and `base_seq`, buffers inbound operations by `seq`, drops duplicates, and starts a catch-up when a gap lasts 500 ms or a watermark is ahead. A pure reducer applies canonical operations (`applyCanonical`) and optimistic intents (`applyIntent`); the shown document is the canonical one with the pending intents replayed on top. Rejections follow the protocol: a newer `current` is merged, transient errors resend the identical body after a delay, `FORBIDDEN` and `MAP_ARCHIVED` block writes, and `STALE_MAP` or `INCOMPATIBLE` reload the snapshot and rebase. Collapse is per-user view state, written optimistically through `ViewStateStore` and never an operation.
- **Socket service.** `MapSocketService` fetches a single-use ticket, opens the WebSocket, validates every inbound message with the generated validators, and reconnects with backoff. It ends at `stopped` when the server refuses the map for good (4401 after a refresh, 4403, 4410). An adapter turns it into the store's `MapTransport` port, which also carries connection events; on reconnect the store catches up before it resends pending work.
- **Canvas and layouts.** The tree and radial layouts are pure functions over measured boxes. Text is measured with a canvas, using the fonts the page loads and caches bounded per editor session. `buildScene` turns the visible tree into geometry (wrapped lines, edges as cubic curves, cross-links with label boxes). The canvas is one `<svg>` with a pan-zoom group; nodes outside the viewport (plus a margin) are culled, text is replaced by a bar at low zoom, and wheel, drag, and pinch input is applied once per animation frame. Colors and icons come from allowlists, never from raw style strings.
- **Editing and shortcuts.** Double click or F2 opens a textarea over the node; Enter, Tab, arrows, Delete, `L` for link mode, drag and drop for moving, and Ctrl/Cmd+Z, Y for undo and redo go through store methods. Single-key shortcuts act only on key presses made on the canvas itself. There is no keyboard trap: Tab and Shift+Tab without a selection, and Shift+Tab with one, always move focus on, and Escape clears the selection first. A `?` panel lists the shortcuts and this exit.
- **Export.** The dialog offers PNG, Markdown, and JSON. Markdown and JSON are downloaded from the export endpoint. PNG is drawn entirely in the browser: the SVG is cloned with computed styles written as presentation attributes (so the CSP is not involved), the fonts it uses are embedded as `data:` URLs, and the clone is drawn to a canvas at up to 2x, reduced to stay under browser size limits. The image works offline.
- **Presence and history.** Other connections appear as avatar chips, remote cursors with name chips, and outlines on the nodes they select or edit, in a color derived from the user id. Presence entries expire after 30 seconds without an update. The history panel pages the operation log newest first (`operations/?before=`), groups it by person and minute using each operation's `created_at`, and highlights the nodes an entry touched. Undo and redo call the REST endpoints once the queue is idle.
- **Accessibility.** The SVG is hidden from assistive technology. A visually hidden outline (an `@angular/aria` tree with roving focus and typeahead) mirrors the visible nodes, follows the canvas selection, and appears as a small panel while focused. The command palette (Ctrl/Cmd+K) is a combobox that selects a node and centers it, opening folded branches on the way. State changes such as saving, offline, and rejected changes are announced through a banner and toasts.

### Session in the browser

- The access token lives only in memory (a signal store) and is never written to storage. The refresh cookie is `HttpOnly` and invisible to the app. On start the app restores the session with a silent refresh, and the navigation guards wait for it to finish.
- A 401 triggers one shared refresh (single flight) and one retry. Across tabs, the refresh runs under a Web Lock (`lattice-auth-refresh`), and tabs exchange new tokens, sign-in, sign-out, and profile changes over a `BroadcastChannel` (`lattice-auth`), in memory only. Where Web Locks are missing, the server-side row lock on session rotation still serialises refreshes.
- Session boundaries: each request is bound to the session generation it was sent in. If the session ends or switches account before the request settles, its result (success or error) is replaced by a `SESSION_CHANGED` error and is neither retried nor applied, so work started for one account cannot show up under another.
- Response validation: every JSON body is checked by a runtime guard that lists each property of its generated type, so a malformed response becomes an `ApiError` instead of a crash.
- Secrets in URL fragments: email links carry one-time tokens in the fragment (`#token=...`), which browsers send neither to servers nor in `Referer`. A page reads the token, keeps it in memory, and removes the fragment from the address bar and history. If a signed-out visitor is redirected to sign-in, the guard keeps the fragment in an in-memory holder (lost on reload) and puts only a token-free `returnUrl` in the query; after signing in in the same tab, the page claims it once. `returnUrl` must be an in-app path.

### Routes

Guards are applied per group as `canMatch`, so a page the user may not open never loads its code.

| Path | Guard | Page |
| --- | --- | --- |
| `/` | none | redirects to `/workspaces` when signed in, else `/auth/login` |
| `/login`, `/verify-email` | none | redirect to the `/auth/...` page, keeping query and fragment |
| `/auth/login`, `/auth/register`, `/auth/check-email`, `/auth/forgot-password` | guests only | sign-in, registration, inbox notice, password reset request |
| `/auth/verify-email`, `/auth/reset-password` | none | email links (token in the fragment) |
| `/account` | signed in | account settings |
| `/invitations/accept` | signed in | accept an invitation (token in the fragment) |
| `/workspaces`, `/workspaces/new` | signed in, verified email | list, create |
| `/workspaces/:slug`, `.../members`, `.../invitations`, `.../settings` | signed in, verified email | overview, members, invitations, settings |
| `/workspaces/:slug/maps/:mapId` | signed in, verified email | map editor (full window, outside the workspace frame) |
| anything else | none | not-found page |

Unverified users are sent to `/verify-email`; signed-out visitors to `/login` with a `returnUrl`.

### UI kit and theming

`shared/ui` is an in-house kit. Behavior (menus, dialogs, overlays, focus) comes from `@angular/aria` and `@angular/cdk` primitives; the components are Lattice's own: button, form field and input, dialog and confirm dialog, menu, toast, tooltip, avatar, and icon. Styling comes from design tokens in `frontend/src/styles/tokens.css` (surfaces, text, borders, accent, status colors, a categorical palette, typography), defined with `light-dark()` so one set serves both schemes. `ThemeService` stores the choice (`system`, `light`, or `dark`) in `localStorage` under `lattice.theme` and sets `data-theme` on the root element; `system` follows the operating system.

## Edge

In the test stack, and in the `edge` target of `frontend/Dockerfile`, nginx runs unprivileged on ports 8080 and 8443. Configuration is in `deploy/nginx`.

- **Routing.** On 8443 (TLS 1.2 and 1.3, HTTP/2): `/api` and `/api/`, `/healthz`, and `/readyz` proxy to the backend; `/ws/` proxies with upgrade support and a one-hour idle timeout; everything else is the Angular build, with a fallback to `index.html` for client routes. Port 8080 answers `/edge-healthz` and redirects everything else to HTTPS. The edge overwrites `X-Forwarded-For`, `X-Forwarded-Proto`, and `X-Request-ID`. It has a fixed address (`LATTICE_EDGE_ADDRESS`) on a dedicated Compose network (`LATTICE_EDGE_SUBNET`), and Uvicorn trusts forwarded headers only from that address (`FORWARDED_ALLOW_IPS`), in the production and the test stack alike (ADR 0018). Django does not read `X-Forwarded-Proto` itself (`SECURE_PROXY_SSL_HEADER` is unset), so the request scheme comes only from that trusted-proxy handling.
- **Content-Security-Policy** on the HTML document: `default-src 'self'`, `script-src 'self'` (no inline scripts, no `eval`; the image build removes the one inline script Angular emits), `style-src 'self'` plus a nonce, `img-src 'self' data: blob:`, `font-src 'self'`, `connect-src 'self'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'none'`, and `upgrade-insecure-requests`. Angular adds styles at runtime, so the edge stamps a per-request nonce (nginx's request id) into `<app-root ngCspNonce>` and the `<style>` tags of `index.html`, which is therefore never cached.
- **Headers on edge responses.** `Strict-Transport-Security: max-age=63072000; includeSubDomains` (no `preload`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, and a restrictive `Permissions-Policy`.
- **Caching.** Content-hashed assets: one year, `immutable`. `config.json`: `no-cache`. `index.html`: `no-store`. Other files and client routes: `no-cache`.
- **Body limit.** `client_max_body_size 256k`, the same cap as the backend; an oversized body gets the same 413 problem document with reason `LIMIT_EXCEEDED`.
- **Logs.** Access logs record the path without the query string and omit authorization headers and cookies. Proxied locations log errors at `emerg` only; upstream diagnostics use a query-free access-log format, so tickets cannot reach nginx logs. Refused or timed-out upstreams therefore appear only as 502/504 responses with upstream timings.
- **Who owns which headers.** The edge adds no headers to proxied `/api`, `/healthz`, and `/readyz` responses. Django sets its own on everything it serves (`backend/common/security.py` and settings): a CSP that denies everything (`default-src 'none'`), `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: no-store, private` on `/api/` responses that set no caching of their own, and, with production settings, HSTS (same value, no preload) and an HTTPS redirect that exempts the health routes. The ASGI body-limit response carries the same baseline headers.

## Test layers

| Layer | Command | What it covers |
| --- | --- | --- |
| Backend | `uv run tasks.py test` (needs the test services) | services, views, constraints, throttling, headers; 90% coverage gate |
| Frontend unit | `uv run tasks.py test` | Vitest with jsdom: stores, guards, session, UI kit, pages |
| Frontend browser mode | `npm run test:browser` (in `frontend/`; also run by `uv run tasks.py test`) | Vitest in headless Chromium for what jsdom cannot do: canvas text widths against SVG, PNG export |
| Benchmarks | `npm run bench` (in `frontend/`) | layout timings on large trees; not part of the gates |
| Browser, stub backend | `uv run tasks.py e2e` | headless Chromium against the development server and a stub backend |
| Edge | `uv run tasks.py edge` | headers, CSP, routing, body limit, an account flow, no CSP violations in the app |
| Full stack | `uv run tasks.py e2e-fullstack` | account and workspace flows through the edge with real email from Mailpit, editor flows (two-user collaboration, session handling, export, keyboard use), plus axe accessibility checks in light and dark |

## Development request routing

The Angular development server uses `frontend/proxy.conf.json`:

| Request path | Destination | Behavior |
| --- | --- | --- |
| `/api` and subpaths | `http://127.0.0.1:8000` | Proxied to the backend |
| `/ws` and subpaths | `http://127.0.0.1:8000` | Proxied with WebSocket forwarding enabled |
| `/healthz`, `/readyz` | `http://127.0.0.1:8000` | Proxied to backend health routes |

The WebSocket proxy route forwards to the implemented ASGI realtime consumer. In the Compose network, the backend connects to PostgreSQL and Redis by service name. From the host, local backend settings use loopback addresses and configurable ports. The proxy targets are fixed to port 8000, the default `LATTICE_BACKEND_PORT`.

## Planned components

None. All phases of the original plan are complete; [operations.md](operations.md) and the README's "Known limitations" list what a production deployment does not cover.
