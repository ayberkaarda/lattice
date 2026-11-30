# Lattice operation protocol

## Scope and availability

This document describes implemented shared map operations, REST transport and realtime WebSocket transport, including tickets, authentication, presence and recovery. The realtime contract follows `backend/apps/realtime/schemas.py` and `consumers.py`, with exported JSON Schemas in `shared-types/*-message.schema.json`.

The realtime transport publishes committed canonical operations through the operation service extension point after transaction commit. Clients recover missing events through REST catch-up and hello/pong watermarks. A successful commit remains successful if the sink fails; publication order across workers is not guaranteed. Do not treat publication as a second commit or require it to confirm a REST response.

The executable contract models are in `backend/apps/operations/schemas.py`; state transitions are in `services.py`, `applier.py`, `inverter.py` and `selectors.py` in that directory. REST paths and response schemas are also described by `openapi.yaml`. JSON Schema references below are files in `shared-types/` relative to this document:

| File | Use |
| --- | --- |
| `operation-submission.schema.json` | Client operation bodies, discriminated by `kind` |
| `canonical-operation.schema.json` | Accepted operations, including per-kind results and restore kinds |
| `inverse-operation.schema.json` | Stored inverse shapes; these are not a general client submission API |
| `node-state.schema.json`, `link-state.schema.json` | Live row states in results, snapshots and conflicts |
| `style.schema.json`, `settings.schema.json` | Stored style and settings documents |
| `reason.schema.json`, `undo-conflict-reason.schema.json` | Rejection vocabulary |
| `undo-redo-request.schema.json` | Undo and redo request bodies |

## REST transport

Use JSON request bodies and bearer access-token authentication. The authenticated user supplies `actor_id`; clients cannot choose it in a body. All paths below include their required trailing slash. `{map_id}` denotes the selected map's UUID.

| Method and path | Successful response |
| --- | --- |
| `GET /api/v1/maps/{map_id}/snapshot/` | 200: snapshot |
| `POST /api/v1/maps/{map_id}/operations/` | 201: newly accepted canonical operation; 200: idempotent replay |
| `GET /api/v1/maps/{map_id}/operations/?since=0` | 200: ascending catch-up page, with the actual last applied sequence replacing `0` |
| `GET /api/v1/maps/{map_id}/operations/?before=1` | 200: descending history page, with the actual exclusive upper bound replacing `1` |
| `POST /api/v1/maps/{map_id}/undo/` | 201: new inverse operation; 200: idempotent replay |
| `POST /api/v1/maps/{map_id}/redo/` | 201: new inverse of an undo; 200: idempotent replay |

Any workspace member can read, including archived maps. Only owners and editors can submit, undo or redo. Missing maps, malformed map IDs and maps outside the caller's membership return 404 `NOT_FOUND`; a member without the required role gets 403 `FORBIDDEN`. A request is handled in this order: authentication (401), the per-user throttle for POST (429), map access (404/403), body or query validation (400/415/422), then, inside the map transaction, a repeat of the access check under the lock, the idempotent replay lookup, the archived check and the operation itself. Every map read (map list and detail, snapshot, view state, operation catch-up and history, export) authorizes the caller and reads the content inside one database snapshot, with the caller's membership locked there, so a removal or role change either took effect before the read or waits for it; content written after the caller lost access is never returned. Such a read can answer 503 `SERVICE_UNAVAILABLE` when it loses a lock race or times out; retry it. New writes to archived maps return 409 `MAP_ARCHIVED`. An already accepted request can still replay while archived, provided access checks pass. A lock or statement timeout while waiting for the map gives 503 `SERVICE_UNAVAILABLE`. Responses use `Cache-Control: no-store, private`.

## Client data model

A snapshot is `{map_id, version, settings, nodes, links}`. It is read from one consistent database state. It contains live rows only, without tombstones or undo stamps. Its `version` is exactly the latest operation sequence reflected in those rows. A newly created map has version 0, empty settings and one root node whose text is the map title (cut to the text limit); root creation is not an operation. The root has `parent_id: null`. Its text and style are editable, but it cannot be moved or deleted (422 `ROOT_IMMUTABLE`). A duplicated map starts the same way: version 0, an empty operation log, every copied node and link at version 1, with the sibling keys and settings of the source and new row IDs.

`NodeState` has all of `{id, parent_id, position, text, style, version}`. `LinkState` has all of `{id, source_id, target_id, label, version}`. Links are directed: uniqueness is on the live ordered `(source_id, target_id)` pair, so the reverse pair is distinct. Nodes in a snapshot are ordered by parent (null first), then position; links by ID. Do not interpret the node array as a depth-first traversal.

Distinguish these counters:

* `seq`: a map-local operation sequence starting at 1. Each accepted operation, including undo and redo, gets the previous map version plus one, under a map lock. A rejected request and an idempotent replay add no sequence.
* Map/snapshot `version`: the latest accepted `seq`, or 0 before any operation. It is a synchronization cursor, not a node version. Map title changes, archive changes and personal view state are outside the content operation log.
* Node/link `version`: starts at 1 and increases by one for every write to that row, including deletion, restoration and sibling rebalancing. Text/label `prev_version` checks compare the whole row version, not a text-only or label-only counter. Versions never roll back during undo.
* `client_seq`: a client request identifier, not a server cursor or an ordering guarantee. The server does not enforce contiguous or increasing submitted values.

Every canonical operation has all of `{seq, actor_id, client_id, client_seq, undo_of_seq, redo_of_seq, created_at, kind, payload, result}`. Normal submissions have null undo/redo references. Undo sets `undo_of_seq` to its target; redo sets `redo_of_seq` to the undo it reverses. The other reference is null. Server-created operations may have null `client_id` and `client_seq`; REST undo/redo preserve the identity from their request. Canonical text/label inverse payloads omit `prev_version`, so consumers must accept both payload variants. `created_at` is the commit time of the operation on the server clock, always an RFC 3339 UTC string with exactly six fractional digits (`2026-11-29T10:15:30.123456Z`); it is the same in REST, ack, broadcast and catch-up, never null, and only informational (order operations by `seq`, never by time). Canonical operations do not expose the stored inverse, preimages or field stamps.

## Validation, style and settings

Operation bodies and nested contract objects are closed: unknown fields are rejected, including undo/redo metadata placed in a payload. Types are strict; strings representing numbers are not integers. All listed payload members are required, even where a value can be null. Optional style/settings keys may be absent. IDs are lower-case, hyphenated UUID strings; newly chosen `node.create.node_id` and `link.create.link_id` must be UUIDv7 with RFC variant bits. Existing IDs and `client_id` need not be v7. A client-chosen row ID must also be **fresh**: the millisecond timestamp embedded in the UUIDv7 must be no more than 24 hours older and no more than 5 minutes newer than server time (`LATTICE_OPERATION_ID_MAX_AGE_SECONDS` and `LATTICE_OPERATION_ID_MAX_AHEAD_SECONDS` in `backend/config/settings/base.py`; they are Django settings, not environment variables). An ID outside that window, or one already used by any row of any map, including deleted rows, is rejected with 422 `INVALID_PAYLOAD` and one identical message, so a rejection does not say whether the ID is stale or occupied. Within the freshness window, whether an ID is occupied is still observable by someone who already knows that ID, because creating it either succeeds or is rejected; fresh UUIDv7 values contain random bits that cannot be guessed. Mint the ID when the user acts, not when a queued request is finally sent after a long offline period. A create that was never accepted and whose ID is now older than the window is rejected; the client must mint a new ID and send it with a new request identity. A create that was accepted still replays idempotently after the window, because a replay is answered before the operation runs and so skips the freshness check.

Node text is a string of 0–2,000 characters; a non-null link label is 1–200 characters. Both reject NUL (422 `INVALID_PAYLOAD`). Null clears a link label; an empty string does not. A text or label longer than the allowed maximum is not a schema error: it is rejected with 409 `LIMIT_EXCEEDED` and `limit` set to `MAX_NODE_TEXT_LENGTH` or `MAX_LINK_LABEL_LENGTH` plus the configured `maximum`, provided that is the only problem with the document. Configured limits can only lower the 2,000 and 200 ceilings, never raise them.

| Document | Permitted optional keys and values |
| --- | --- |
| Style | `color`: `#[0-9a-f]{6}`; `icon`: `star`, `flag`, `check`, `alert`, `question`, `idea`, `heart`, `bookmark`, `clock`, `user`, `link`, `lock` |
| Settings | `layout`: `radial` or `horizontal`; `theme`: `clay`, `ochre`, `moss`, `fern`, `lagoon`, `cobalt`, `iris`, `orchid` |

Stored documents may be `{}` but never contain null values. A `style_patch` or `settings_patch` must contain at least one permitted key. Merge follows RFC 7396: omitted keys stay unchanged, non-null values replace their key, and null removes the key. A patch can be accepted even if its values are already present or a removed key was absent. Last writer wins **per key**, in server sequence order; unrelated keys survive concurrent patches. Display defaults for absent keys are not specified.

## Submission and idempotency

Submit exactly `{client_id, client_seq, kind, payload}` to the operations endpoint. No batch submission shape is specified. Use a stable client UUID and a fresh positive `client_seq` for each logical request; persistence and allocation across browser tabs are client responsibilities, not specified by the server.

The idempotency key is `(map, authenticated actor, client_id, client_seq)`, shared across normal submission, undo and redo. For a normal operation, equality compares the validated `{kind, payload}`; for undo/redo it compares `{action, expected_target_seq}` where the action distinguishes undo from redo. The comparison uses a SHA-256 hash of sorted-key, compact JSON. JSON member order does not distinguish requests.

Resubmit the identical body and endpoint after a lost response or uncertain network outcome. If that key already committed the same request, the response is the original canonical operation with HTTP 200, even if later operations changed the map. It is not applied or published again. Reusing that key with different content or action gives 409 `IDEMPOTENCY_MISMATCH`. A replay still requires valid authentication, authorization and body validation and is still throttled; it does not repeat the row-ID freshness check. Failed transactions do not store an idempotency record. No separate key expiration period is specified.

Never revise an in-flight request under its existing key. A revised intent should use a fresh sequence only after resolving the original outcome. Changing the key alone is unsafe for a request whose commit status is unknown: both requests could commit.

## Operation kinds

In the table, `NodeState` and `LinkState` mean the complete shapes above. `Placement` means `{node_id, position, version}`. Arrays shown in results are required even when empty. Every referenced node/link must belong to the selected map. Missing/cross-map targets give `NOT_FOUND`; deleted node targets give `NODE_DELETED`, deleted destination parents give `PARENT_DELETED`, and missing/deleted link targets give `NOT_FOUND`. Restore has the additional marker rules below. The limits section applies to all kinds.

An inverse is stored by the server as `{kind, payload}` and built from the pre-change state. The inverse column describes that stored operation, not another body the client should send. Let `S` be the sequence assigned to the operation being inverted.

| Kind | Required payload fields | Validation and concurrency rule | Canonical result | Stored inverse |
| --- | --- | --- | --- | --- |
| `node.create` | `node_id`, `parent_id`, `after_id` (UUID or null), `text`, `style` | New fresh UUIDv7; parent live; valid sibling anchor; text/style, live node count and resulting depth limits. No version precondition. | `{node: NodeState, rebalanced: Placement[]}` | `node.delete` with `{node_id, base_seq: S}` |
| `node.update_text` | `node_id`, `text`, `prev_version` | Live node, including root; `prev_version` must equal current row version or `VERSION_CONFLICT`; text limits. | `{version}`; new text is in canonical payload | `node.update_text` with `{node_id, text}` containing the old text, without `prev_version` |
| `node.update_style` | `node_id`, `style_patch` | Live node, including root; nonempty permitted merge patch; merged style size limit. Last writer wins per patched key; no `prev_version`. | `{style, version}` containing the whole merged style | `node.update_style` with `{node_id, style_patch}` restoring old values of patched keys; null for keys previously absent |
| `node.move` | `node_id`, `parent_id`, `after_id` (UUID or null) | Live non-root node; live destination parent; parent cannot be self or a descendant; subtree fits depth limit; valid anchor excluding moving node. No version precondition: apply requested placement to current structure. | `{position, version, rebalanced: Placement[]}`; new parent is in canonical payload | `node.move` with `{node_id, parent_id, after_id}` recording old parent and preceding live sibling |
| `node.delete` | `node_id`, `base_seq` | Live non-root; `base_seq` is a non-negative map version no greater than the map's current version (0 is valid for a map without operations; a larger value gives 422 `INVALID_PAYLOAD`); reject `SUBTREE_CHANGED` if any live node in its current subtree or any live incident link has `last_seq > base_seq`. This covers text, style, structure, creation, link changes and position rewrites. | `{node_ids: UUID[], link_ids: UUID[]}`; at least one node | `node.restore` with `{node_id, deleted_by_seq: S}` |
| `node.restore` (server only) | `node_id`, `deleted_by_seq` | Undo/redo only; root of deletion must still have this marker and have a live parent; restored nodes/links must fit counts/depth. Recorded anchor falls back to first when invalid. | `{nodes: NodeState[], links: LinkState[], skipped_links: UUID[], rebalanced: Placement[]}`; at least one node | `node.delete` with `{node_id, base_seq: S}` |
| `link.create` | `link_id`, `source_id`, `target_id`, `label` (string or null) | New fresh UUIDv7; two distinct live endpoints (a missing or cross-map endpoint gives `NOT_FOUND`, a deleted one `NODE_DELETED`); no live link with the same ordered pair; label and live link count limits. No version precondition. Self-links or an occupied pair give `INVALID_PAYLOAD`. | `{link: LinkState}` | `link.delete` with `{link_id}` |
| `link.update` | `link_id`, `label` (string or null), `prev_version` | Live link; exact current row version or `VERSION_CONFLICT`; label limits. | `{version}`; new label is in canonical payload | `link.update` with `{link_id, label}` containing the old label, without `prev_version` |
| `link.delete` | `link_id` | Live link. No `prev_version` or `base_seq` precondition. | `{}` | `link.restore` with `{link_id, deleted_by_seq: S}` |
| `link.restore` (server only) | `link_id`, `deleted_by_seq` | Undo/redo only; link still bears this deletion marker; both endpoints live; ordered pair free; live link count limit. | `{link: LinkState}` | `link.delete` with `{link_id}` |
| `map.update_settings` | `settings_patch` | Nonempty permitted merge patch; merged settings size limit. Last writer wins per patched key; no version precondition. | `{settings}` containing the whole merged document | `map.update_settings` with `{settings_patch}` restoring old values of patched keys; null for previously absent keys |

Directly submitting either restore kind, omitting a required member, or supplying `prev_version` to a kind that does not declare it returns 422 `INVALID_PAYLOAD`. There is no client operation for creating a second root, changing link endpoints, renaming a map, or writing collapsed state.

## Sibling ordering and rebalances

Clients send `after_id`, never a position key. Null means first child; otherwise it must identify a live child of the destination parent. A move cannot anchor to itself. A missing, deleted, cross-map or wrong-parent anchor gives 422 `INVALID_ANCHOR`. Concurrent creates/moves are evaluated against the live sibling list when each request executes; no automatic preservation of the client's earlier sibling indices is promised.

The server assigns `position`: 1–64 base-62 ASCII characters (`^[0-9A-Za-z]*[1-9A-Za-z]$`), so a key never ends in `0`; the schema, the generator and the database check use this one rule. Sort siblings using byte-wise order (`0–9`, `A–Z`, `a–z`), equivalent to JavaScript string `<` for these keys; do not use locale collation. Live siblings of one parent have distinct keys. The first child of a parent without live children gets `V`. Clients never generate fractional keys.

If insertion would require a longer key, the server rebalances destination siblings in the same transaction. Create, move and node restore results carry `rebalanced`, each entry giving the affected sibling's authoritative new position and version. Apply every entry, including those for nodes unrelated to the user's visible action. A rebalance does not create another operation sequence; it bumps affected sibling versions and `last_seq`, which can invalidate a pending text edit or delete precondition. It is not a new semantic move of each sibling.

Stored inverses restore the old parent and recorded preceding sibling, rather than the old position string. If that anchor is no longer a live sibling, the server inserts first. The canonical inverse payload can still name the invalid original anchor: apply the result's actual `position`, not a local re-execution of the anchor calculation.

## Deletion and restoration

Deletion is soft. `node.delete` traverses the currently live subtree and marks those nodes and all currently live links touching them with its sequence; links to nodes outside the subtree are included. Rows already deleted keep their old deletion marker. Remove exactly the result's `node_ids` and `link_ids` from canonical live state. Deleting the same node again is a rejection, unless it is an idempotent replay of the original request.

`base_seq` is the map version the user observed when deciding to delete, not the node version. It is 0 for a map without operations and may not exceed the map's current version (422 `INVALID_PAYLOAD`). Preserve that decision boundary; automatically raising it on retry would discard the protection against unseen changes. The comparison covers the nodes of the current live subtree and the live links touching them; an already deleted descendant or link is not included, so a change to a row that was deleted before the request cannot cause `SUBTREE_CHANGED`.

Node restoration revives nodes carrying exactly the referenced deletion marker, leaving previously deleted descendants deleted. It requires the deleted subtree root's parent to be live. The root gets a newly assigned position under that parent; descendants retain their stored structure/positions. Nodes and revived links increase their existing versions rather than resetting to 1. Apply full states from `nodes` and `links`, plus `rebalanced`.

Links carrying that marker revive only if both endpoints are live and their directed pair is free. Otherwise they remain deleted and their IDs appear in `skipped_links`. Skipping these links can coexist with successful node restoration. A count/depth limit failure rejects the whole inverse transaction, rather than partially restoring rows. Standalone `link.restore` instead fails if an endpoint is unavailable or the pair is occupied; it has no skipped-link result.

Deletion markers and deleted row versions are not in snapshots or canonical deletion results; normal clients do not need to reconstruct them to undo. Restoration is obtained through undo/redo, not a direct restore submission. Personal collapsed-state rows survive content deletion and become visible again if their node is restored; archiving separately removes map view state.

## Undo and redo

Both endpoints take exactly `{client_id, client_seq, expected_target_seq}`. They append a new canonical inverse operation, advancing map and affected row versions, rather than removing log entries. Redo applies the inverse stored on the undo; it does not resubmit the original creation operation. For example, redo of an undone create produces a restore.

Undo eligibility is per authenticated actor and map, across that actor's clients. The server considers only the actor's latest **100 normal and redo operations** (`undo_of_seq` null), counting already undone entries toward that window. The target is the newest one in the window that has no undo referencing it. Undo operations themselves are not undo targets. No target yields 404 `NOTHING_TO_UNDO`; a target different from `expected_target_seq` yields 409 `UNDO_CONFLICT` with `detail: "TARGET_CHANGED"`. The server does not skip an eligible but conflicting newest target to undo an older one.

Redo targets the actor's latest undo that has not been redone and occurred after the actor's last normal operation (both undo/redo references null). A new normal operation by that actor clears the redo chain; another actor's operation does not clear it, but can cause conflicts. `expected_target_seq` for redo names the **undo operation**, not the original operation. There is no separate redo depth or age limit specified by its selector.

Before applying either inverse, every field stamp the target wrote must still match its recorded post-operation stamp. Stamps cover node text, node structure (parent/position), every style key (`color` and `icon`), link label and each settings key. The comparison covers the complete style-stamp state of a created or restored node, including keys that were absent at creation or restoration: if anyone sets such a key afterwards, undoing the creation or the restoration is `UNDO_CONFLICT` with `FIELD_CHANGED`. They are server-internal, absent from snapshots/results. A later write of the same value still changes its stamp. Undo/redo reinstates previous stamps so consecutive undos can proceed, while row versions and map sequences continue increasing. Unrelated fields need not conflict merely because their row version changed.

An inverse that deletes a subtree (the inverse of `node.create` and of `node.restore`) does not use `base_seq` or `last_seq`. It may remove only rows the reversed operation brought to life: the created node, or the nodes and links a restore revived. The live subtree under the target node and the live links touching it must be exactly that set at the moment of the undo; any other live descendant or incident link, or a missing one, gives `SUBTREE_CHANGED`. Together with the stamp comparison this means an actor's consecutive undos succeed, while another actor's later work (a child added under a created node, a link drawn to it, a restored row) is never deleted by an undo. Inverse validity, liveness and limits still apply; text and label length limits are not re-applied to restored values.

All undo sub-reasons travel as the exact string in Problem Details `detail`, with top-level `reason: "UNDO_CONFLICT"` and HTTP 409; there is no separate wire `sub_reason` member.

| `detail` | Meaning and client response |
| --- | --- |
| `TARGET_CHANGED` | Eligible target differs from expected. Catch up, recompute local eligibility, and require a new undo/redo intent before targeting a different operation. |
| `FIELD_CHANGED` | A target-written field was overwritten, its row is now deleted or missing, its version precondition no longer holds, or restore's deletion marker or link pair is no longer usable. Catch up and report the conflict; do not force the inverse. |
| `SUBTREE_CHANGED` | Inverse deletion would remove rows the reversed operation did not bring to life (for example a child or link added later). Catch up and report that undo cannot safely delete this subtree. |
| `PARENT_DELETED` | Restore/move needs an unavailable parent or standalone link restore needs live endpoints. Catch up and refresh eligibility. |
| `CYCLE` | Inverse move would now create a cycle. Catch up and report the structural conflict. |
| `INVALID_ANCHOR` | Inverse reports invalid placement. Catch up and refresh placement; ordinary missing recorded anchors normally fall back to first. |
| `LIMIT_EXCEEDED` | Inverse would exceed current limits. Preserve the failure; display `limit`/`maximum` when supplied. Retry only after conditions change. |

## Rejections and recovery

Errors use `application/problem+json` with required `{type, title, status, detail, reason}` and normally `instance` equal to the request path. `type` is `urn:lattice:problem:` followed by the lower-case reason with underscores replaced by hyphens; `title` is the HTTP status phrase. Optional `errors` maps dotted field paths to arrays of messages. Domain extensions are top-level members: `current` for `VERSION_CONFLICT`, and `limit` plus `maximum` for `LIMIT_EXCEEDED` (also retained when wrapped as an undo conflict). There is no common rejection sequence, client identity or nested error envelope. Use the outstanding HTTP request to correlate a rejection.

An operation rejection rolls back its mutation/log entry. A network failure or generic internal failure can leave the client uncertain about whether a request committed; resolve uncertainty through identical replay and catch-up. Do not discard the user's draft text when removing a rejected optimistic effect.

This table covers every value of `reason.schema.json`. Workspace/account reasons are included for completeness and are not operation-specific outcomes. Status comes from the raised exception/HTTP context, not a universal enum-to-status function.

| Reason | HTTP status | Client action |
| --- | --- | --- |
| `VERSION_CONFLICT` | 409 | Preserve the draft; use full `current` node/link state for comparison, catch up, and merge or ask the user to resolve. A revised edit needs the accepted current row version and a fresh request identity. Do not assume `current` supplies a map cursor. |
| `SUBTREE_CHANGED` | 409 | Catch up, show the changed subtree/links, and obtain a fresh delete decision before using a newer `base_seq`. |
| `UNDO_CONFLICT` | 409 | Handle `detail` using the sub-reason table; do not silently target another operation. |
| `IDEMPOTENCY_MISMATCH` | 409 | Stop retrying the altered request under that key; recover its original request/outcome from local records and the log before issuing a new intent. |
| `LAST_OWNER` | 409 | Workspace membership action: retain an owner before retrying. |
| `ALREADY_MEMBER` | 409 | Membership action: refresh membership and remove the duplicate action. |
| `INACTIVE_USER` | 409 | Membership action: the chosen member's account is deactivated; refresh the member list and choose an active member. |
| `NOT_FOUND` | 404 | Refresh access/target state. Missing, inaccessible and cross-map resources are intentionally indistinguishable; a deleted link also appears missing. Stop dependent writes if map access is lost. |
| `NOTHING_TO_UNDO` | 404 | Refresh the actor's history and disable the unavailable undo/redo action. |
| `NODE_DELETED` | 409 | Catch up; remove the optimistic operation against the deleted node (or a link endpoint) and revisit dependent queued intents. |
| `PARENT_DELETED` | 409 | Catch up; select a live destination only as a revised intent. |
| `CYCLE` | 422 | Reject the proposed move locally and choose a valid parent. |
| `INVALID_ANCHOR` | 422 | Refresh siblings and revise placement. Null is first, not append. |
| `ROOT_IMMUTABLE` | 422 | Remove the attempted root move/delete; keep root content editing available. |
| `INVALID_PAYLOAD` | 422 | Correct the fields identified by `errors` or the semantic problem described in `detail`. Includes a client-chosen row ID that is stale, too far ahead or already used (one uniform message, so mint a new UUIDv7), self-links, occupied directed link pairs, a `base_seq` or `since` ahead of the map version, and invalid `since`, `before` or `page_size`. |
| `LIMIT_EXCEEDED` | 409 (413 for an oversized request body) | Display `limit` and `maximum`; reduce the operation's effect or retry after capacity changes. Over-long text or labels use this reason too. The 413 from the body-size cap is produced before the application runs and carries no `limit` or `maximum`. |
| `FORBIDDEN` | 403 | Refresh permissions and stop unauthorized mutations. |
| `MAP_ARCHIVED` | 409 | Stop new content mutations and refresh map metadata; an authorized owner must unarchive before new writes. |
| `RATE_LIMITED` | 429 | Honor `Retry-After` when supplied; retry the identical request with bounded backoff. |
| `STALE_MAP` | 410 | Replace canonical state with a fresh snapshot and rebase remaining intents. |
| `MALFORMED_REQUEST` | 400 | Correct unparseable request syntax; do not retry the same malformed bytes. |
| `NOT_AUTHENTICATED` | 401 | Obtain authentication before retrying. |
| `AUTHENTICATION_FAILED` | 401 | REST submission, undo and redo recheck the session under database locks; revocation or expiry before application gives this response and commits nothing. Renew authentication or sign in, then reconcile before retrying uncertain writes. |
| `INVALID_CREDENTIALS` | 401 for login; 422 for wrong current password | Account action: correct credentials; this is not an operation conflict. |
| `INVALID_TOKEN` | 422 | Account/invitation action: obtain a valid link or invitation; do not interpret this as a row version conflict. |
| `CSRF_FAILED` | 403 | Correct the request origin/CSRF proof for the affected account flow. |
| `EMAIL_NOT_VERIFIED` | 403 | Complete email verification before the protected action. |
| `METHOD_NOT_ALLOWED` | 405 | Use the method listed for the route. |
| `NOT_ACCEPTABLE` | 406 | Request an available response representation. |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | Send a supported request content type, normally `application/json`. |
| `INTERNAL_ERROR` | 500 | Preserve pending intent; resolve uncertain commits with identical replay/catch-up and retry with backoff. |
| `SERVICE_UNAVAILABLE` | 503 | Retry identical requests with backoff; this includes lock and statement timeouts, deadlock or serialization aborts on operation, auth and workspace endpoints, and an unavailable throttle store. A busy refresh or logout returns this status and keeps the refresh cookie; back off and retry without treating 503 as a sign-out. There is no distinct map-busy reason. The aborted transaction is rolled back; retry the identical request, which idempotent replay makes safe. |

## Catch-up and history paging

Exactly one of `since` and `before` is required; supplying neither or both returns 422 `INVALID_PAYLOAD`. Operation pages are `{next, results}` with no `count` or `previous`. `next` is a URL or null; `results` contains canonical operations. Use `page_size` from 1 through 500, default 500; invalid values are rejected with 422, not clamped. `since` and `before` are decimal digit strings (1–16 digits) within the same bounds as the body types: `since` is a map version from 0 to the map's current version, `before` is a sequence from 1 to 9,007,199,254,740,991; a value outside its range, or any non-numeric text, gives 422 `INVALID_PAYLOAD`. `next` is an absolute URL that keeps the other query parameters.

Catch-up returns `seq > since`, ascending. Apply only contiguous new sequences, then use `next` or the last applied sequence to continue. If the map is more than 2,000 operations ahead of `since`, return 410 `STALE_MAP` and reload the snapshot. Exactly 2,000 behind is allowed. The test is repeated per request; a rapidly advancing map can require a snapshot during paging. `next` replaces `since` with the last returned sequence when another row exists. A page without more rows has `next: null`; this means caught up at that read, not subscribed to future changes. Polling frequency is not specified. A `since` ahead of the map's current version is rejected (422), so a client whose cursor is ahead of the server (for example after a restored database) must reload the snapshot.

History returns `seq < before`, descending. To include a known latest operation at sequence `S`, start with `before=S+1`; `before=S` excludes it. A `before` above the current version simply returns the newest operations. `next` replaces `before` with the last returned sequence. History browsing must not apply old operations again to the current map state. No history retention duration or fixed upper bound across pages is specified. Catch-up/history pages are not a single frozen multi-page snapshot.

## Limits

Configured domain values below are defaults from `backend/config/env.py`, wired through `backend/config/settings/base.py`. Runtime values may differ: each is read from the environment variable `LATTICE_` plus the name in the table (for example `LATTICE_MAX_NODES_PER_MAP`). The text, label, style and settings limits can only be lowered below the fixed contract ceilings given here, never raised; the node, link, depth and map counts have wider permitted ranges in `config/env.py`. Limit failures expose the active `maximum`; there is no limit-discovery field in the snapshot.

| Domain limit name | Default and interpretation |
| --- | --- |
| `MAX_NODES_PER_MAP` | 10,000 live nodes, including root |
| `MAX_TREE_DEPTH` | 256 levels including root; root depth 0, valid depth strictly below 256. Creation, move and restore check the resulting deepest node. |
| `MAX_LINKS_PER_MAP` | 20,000 live links |
| `MAX_MAPS_PER_WORKSPACE` | 1,000 maps, including archived maps; applies to map creation outside operation submission |
| `MAX_NODE_TEXT_LENGTH` | 2,000 characters, which is also the fixed ceiling a configured value cannot exceed |
| `MAX_LINK_LABEL_LENGTH` | 200 characters, also the fixed ceiling |
| `MAX_STYLE_BYTES` | 4,096 bytes of stored compact UTF-8 JSON after merge, with non-ASCII characters encoded directly; also the ceiling |
| `MAX_SETTINGS_BYTES` | 8,192 bytes measured the same way after merge; also the ceiling |

Other bounds:

* `client_seq` and row versions: 1–2,147,483,647. Operation `seq`, `deleted_by_seq` and `expected_target_seq`: 1–9,007,199,254,740,991. `base_seq` and the snapshot or map version can also be 0. Behavior at counter exhaustion is not specified.
* Position keys: 1–64 base-62 characters, never ending in `0`.
* Request body size: 256 × 1,024 bytes (`DATA_UPLOAD_MAX_MEMORY_SIZE`), enforced by an ASGI layer in front of Django. A larger declared or streamed body gets 413 with a Problem Details body whose `reason` is `LIMIT_EXCEEDED` (without `limit` and `maximum`); an invalid `Content-Length` gets 400 `MALFORMED_REQUEST`.
* POST submission, undo and redo share one Redis token bucket per user with WebSocket submissions across maps and connections: refill 20 operations/second, burst 50. WebSocket submissions additionally draw from a per-connection bucket with the same limits; admission takes from both or neither. Replays also consume tokens. Exhaustion gives HTTP 429 `RATE_LIMITED` with `Retry-After`; an unavailable limiter gives 503 `SERVICE_UNAVAILABLE`. GET operation paging and snapshot loading have no operation-specific throttle.
* Bounded transaction settings for operations, auth and workspace writes: lock timeout 2,000 ms; statement timeout 5,000 ms. Exceeding either is 503 `SERVICE_UNAVAILABLE`.
* Undo window: 100 normal/redo operations of the actor; catch-up gap: 2,000; operation page maximum/default: 500.

## Worked sequence: create, conflicting edit, delete, undo

This example uses map `01900000-0000-7000-8000-000000000001`. Its version-0 snapshot has only root `01900000-0000-7000-8000-000000000002`; the root has no children. The JSON bodies below use the declared submission, canonical, undo-request and Problem Details shapes. They are illustrative bodies, without transport wrappers, and their IDs are readable placeholders: a real server rejects a UUIDv7 whose embedded time is outside the freshness window, so a client mints real IDs when the user acts. Assume no unshown operations.

### 1. Create a child

POST `/api/v1/maps/01900000-0000-7000-8000-000000000001/operations/`:

```json
{
  "client_id": "01900000-0000-7000-8000-000000000010",
  "client_seq": 1,
  "kind": "node.create",
  "payload": {
    "node_id": "01900000-0000-7000-8000-000000000003",
    "parent_id": "01900000-0000-7000-8000-000000000002",
    "after_id": null,
    "text": "Draft",
    "style": {}
  }
}
```

HTTP 201:

```json
{
  "seq": 1,
  "actor_id": "01900000-0000-7000-8000-000000000020",
  "client_id": "01900000-0000-7000-8000-000000000010",
  "client_seq": 1,
  "undo_of_seq": null,
  "redo_of_seq": null,
  "created_at": "2026-11-29T10:15:00.000000Z",
  "kind": "node.create",
  "payload": {
    "node_id": "01900000-0000-7000-8000-000000000003",
    "parent_id": "01900000-0000-7000-8000-000000000002",
    "after_id": null,
    "text": "Draft",
    "style": {}
  },
  "result": {
    "node": {
      "id": "01900000-0000-7000-8000-000000000003",
      "parent_id": "01900000-0000-7000-8000-000000000002",
      "position": "V",
      "text": "Draft",
      "style": {},
      "version": 1
    },
    "rebalanced": []
  }
}
```

### 2. Another edit wins, then the stale edit conflicts

Another actor POSTs to the same operations path:

```json
{
  "client_id": "01900000-0000-7000-8000-000000000011",
  "client_seq": 1,
  "kind": "node.update_text",
  "payload": {
    "node_id": "01900000-0000-7000-8000-000000000003",
    "text": "Shared draft",
    "prev_version": 1
  }
}
```

HTTP 201 (also subsequently returned by catch-up):

```json
{
  "seq": 2,
  "actor_id": "01900000-0000-7000-8000-000000000021",
  "client_id": "01900000-0000-7000-8000-000000000011",
  "client_seq": 1,
  "undo_of_seq": null,
  "redo_of_seq": null,
  "created_at": "2026-11-29T10:15:04.512000Z",
  "kind": "node.update_text",
  "payload": {
    "node_id": "01900000-0000-7000-8000-000000000003",
    "text": "Shared draft",
    "prev_version": 1
  },
  "result": {"version": 2}
}
```

The first actor, still editing version 1, POSTs:

```json
{
  "client_id": "01900000-0000-7000-8000-000000000010",
  "client_seq": 2,
  "kind": "node.update_text",
  "payload": {
    "node_id": "01900000-0000-7000-8000-000000000003",
    "text": "Local draft",
    "prev_version": 1
  }
}
```

HTTP 409, with no sequence allocated:

```json
{
  "type": "urn:lattice:problem:version-conflict",
  "title": "Conflict",
  "status": 409,
  "detail": "The version does not match the current version.",
  "reason": "VERSION_CONFLICT",
  "instance": "/api/v1/maps/01900000-0000-7000-8000-000000000001/operations/",
  "current": {
    "id": "01900000-0000-7000-8000-000000000003",
    "parent_id": "01900000-0000-7000-8000-000000000002",
    "position": "V",
    "text": "Shared draft",
    "style": {},
    "version": 2
  }
}
```

The client retains the local draft separately and catches up with `?since=1`, incorporating sequence 2. The user then decides to delete the now-observed node instead of submitting a revised text edit.

### 3. Delete against observed map sequence 2

POST to the operations path:

```json
{
  "client_id": "01900000-0000-7000-8000-000000000010",
  "client_seq": 3,
  "kind": "node.delete",
  "payload": {
    "node_id": "01900000-0000-7000-8000-000000000003",
    "base_seq": 2
  }
}
```

HTTP 201:

```json
{
  "seq": 3,
  "actor_id": "01900000-0000-7000-8000-000000000020",
  "client_id": "01900000-0000-7000-8000-000000000010",
  "client_seq": 3,
  "undo_of_seq": null,
  "redo_of_seq": null,
  "created_at": "2026-11-29T10:15:09.031000Z",
  "kind": "node.delete",
  "payload": {
    "node_id": "01900000-0000-7000-8000-000000000003",
    "base_seq": 2
  },
  "result": {
    "node_ids": ["01900000-0000-7000-8000-000000000003"],
    "link_ids": []
  }
}
```

The node is absent from live state. Its stored version rose from 2 to 3 during deletion, though the delete result does not expose that version.

### 4. Undo the deletion

POST `/api/v1/maps/01900000-0000-7000-8000-000000000001/undo/`:

```json
{
  "client_id": "01900000-0000-7000-8000-000000000010",
  "client_seq": 4,
  "expected_target_seq": 3
}
```

HTTP 201:

```json
{
  "seq": 4,
  "actor_id": "01900000-0000-7000-8000-000000000020",
  "client_id": "01900000-0000-7000-8000-000000000010",
  "client_seq": 4,
  "undo_of_seq": 3,
  "redo_of_seq": null,
  "created_at": "2026-11-29T10:15:12.708000Z",
  "kind": "node.restore",
  "payload": {
    "node_id": "01900000-0000-7000-8000-000000000003",
    "deleted_by_seq": 3
  },
  "result": {
    "nodes": [{
      "id": "01900000-0000-7000-8000-000000000003",
      "parent_id": "01900000-0000-7000-8000-000000000002",
      "position": "V",
      "text": "Shared draft",
      "style": {},
      "version": 4
    }],
    "links": [],
    "skipped_links": [],
    "rebalanced": []
  }
}
```

Canonical map version is now 4. Undo restored the accepted text, not the rejected local draft. A subsequent redo would use a fresh client request identity and `expected_target_seq: 4` at the redo endpoint.

## Optimistic reconciliation algorithm

The following is client implementation guidance derived from the contract; it does not add server fields or guarantees.

1. Load the snapshot. Keep a canonical state and a cursor equal to its `version`. Keep a separate ordered queue of local intents, immutable bodies for requests already sent, their identities and outcome status, plus drafts needed for conflict resolution. Render a projection built by applying pending intents over canonical state. Optimistic placeholders and speculative ordering belong only to that projection.
2. Validate local intents against the schemas and currently known liveness/structure. Allocate a UUIDv7 for a new row when the user acts (an ID older than 24 hours when it is finally sent is rejected) and a fresh request identity. Serialize dependent writes, preferably one outstanding mutation per map, so a later edit uses the acknowledged row version. Server serialization alone does not guarantee browser requests arrive in the order sent. Never put speculative position keys or undo metadata in submission bodies.
3. Collect canonical operations from POST responses and catch-up. Match local acknowledgements using actor, client ID and client sequence, within the map. Deduplicate by map sequence. A replay may acknowledge a request whose operation is already incorporated; settle its pending entry without applying it twice. Buffer an operation with `seq > cursor + 1` and fetch `?since=cursor` before applying it. Never advance the cursor across a gap merely because a POST returned a later sequence.
4. Apply contiguous operations to canonical state using canonical payload **and** result. Create/restore upserts full returned row states. Text/label updates take their value from payload and version from result, including inverse payloads lacking `prev_version`. Style/settings replace the local document with the full merged result. Move takes parent from payload and actual position/version from result. Delete removes the exact returned IDs (link deletion uses its payload ID). Apply every rebalance position/version. Keep skipped links absent. Advance the canonical cursor to each incorporated sequence.
5. Remove acknowledged intents from the optimistic queue once their canonical effect is incorporated (or already covered by a snapshot). Rebuild the optimistic projection from canonical state and the remaining queue, rather than replaying the canonical operation onto an already optimistic tree. Recheck dependencies, live parents/endpoints, sibling anchors and cycles after every change. An unsent intent can be recomputed against the new base; an already sent body's identity/content must stay fixed until resolved.
6. Rebase text/label intents carefully. A `prev_version` invalidated only by an unrelated row write still needs a new version before a revised submission. If accepted text/label changed, preserve both versions and merge or request a user decision before replacing the accepted value. Reapply style/settings patches by key. Reevaluate moves against current structure. Do not automatically change delete `base_seq`, retarget undo/redo, or choose another parent/anchor when that changes the user's decision. Drop or suspend dependent queued intents whose targets were deleted, preserving drafts.
7. On a definite rejection, remove its optimistic effect, catch up where the reason indicates stale state, and rebuild the projection. Use `current` as conflict context; it has no map sequence and cannot by itself advance canonical state. Any revised request uses a fresh identity. On connection failure, 500 or uncertain timeout, keep the original sent body and retry it identically to determine whether it committed; do not concurrently send a revised replacement.
8. On reconnect or after a gap, catch up from the last contiguous canonical cursor. Reload the snapshot on `STALE_MAP`, or if a missing sequence or incompatible state/result cannot be reconciled from the log. Replace canonical state atomically with the snapshot and its cursor, then rebase pending intents. A snapshot contains no submission identities: resolve uncertain sent requests through identical replay (and catch-up/history as needed), even if their canonical result sequence is now at or below the snapshot version. Do not resend all queued creations with new keys after a reload, except a queued creation that was never accepted and whose row ID is now older than the freshness window: it must be re-minted with a new ID and request identity.
9. Continue polling catch-up while the map is open; no polling interval is specified. Handle lost authorization/archive state before sending more mutations. A history page is for browsing/eligibility reconstruction and must not be replayed onto current canonical state in descending order.

## WebSocket connection lifecycle

These sections describe the implemented realtime wire contract. Validation, operation results, idempotency and REST recovery use the definitions above. Each message has a matching schema in `shared-types/`; server presence updates use `presence-broadcast-message.schema.json`, and client updates use `presence-update-message.schema.json`.

1. With an in-memory access token, obtain a ticket using the bearer-authenticated POST below.
2. Open <code>/ws/maps/{map_id}/?ticket=&lt;ticket&gt;</code> on the API origin, using wss with HTTPS or ws for local HTTP development. URL-encode the ticket. The browser supplies Origin, which must be on LATTICE_ALLOWED_ORIGINS.
3. The handshake checks the strict Origin allowlist **before anything else**. With an allowed Origin, the consumer accepts the transport, then atomically consumes the ticket using Redis GETDEL and validates its map binding, so later failures can carry WebSocket close codes. The opaque random 256-bit ticket lasts 30 seconds and is bound to user, AuthSession and map. Only one concurrent attempt can consume it. Obtain a new ticket after any failed or uncertain attempt.
4. The consumer joins the user/map groups, rechecks account, session, membership and archive state, and acquires a per-user socket slot. It joins presence, sends hello and publishes presence.snapshot to the other map sockets. Buffer broadcasts before fetching a snapshot.
5. Send application ping every 25 seconds; connections silent for 60 seconds close. Renew authorization with a fresh ticket from the same AuthSession at least every 15 minutes, allowing time for issuance and delivery. Session revocation or expiry closes with 4401 independently of renewal.
6. On disconnect retain the contiguous cursor and immutable unresolved submissions. Reconnect with a new ticket and follow the recovery procedure below.

Ticket request (HTTP, not a socket message):

~~~http
POST /api/v1/realtime/tickets/
Authorization: Bearer <access-token>
Content-Type: application/json

{"map_id":"01900000-0000-7000-8000-000000000001"}
~~~

Successful response: HTTP 201 with JSON:

~~~json
{"ticket":"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq","expires_in":30}
~~~

| Field | Type | Meaning |
| --- | --- | --- |
| Request map_id | UUID string | Selected map; issuance checks current account, session, membership and archive state. |
| Response ticket | string | Opaque one-time credential, valid 30 seconds. Do not parse or reuse it. |
| Response expires_in | integer | Unused ticket lifetime in seconds; default 30. |

Example URL: <code>wss://lattice.example/ws/maps/01900000-0000-7000-8000-000000000001/?ticket=ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq</code>. Tickets are 43-character unpadded base64url strings matching `^[A-Za-z0-9_-]{43}$`. Never put access or refresh tokens in the URL. Tickets and all query strings are redacted from nginx and uvicorn access logs; clients must avoid logging credentials. Ticket issuance allows any workspace member, including viewers, but rejects archived maps with HTTP 409 `MAP_ARCHIVED`; inaccessible maps give 404 `NOT_FOUND`. Issuance is throttled to 60 requests/minute/user (429 `RATE_LIMITED`), and unavailable Redis gives 503 `SERVICE_UNAVAILABLE`.

| Close code | Meaning | Client response |
| --- | --- | --- |
| 1001 | No inbound traffic for 60 seconds | Reconnect with a new ticket and resume heartbeats. |
| 1003 | Binary message | Send JSON text messages. |
| 1009 | Inbound message exceeds 65,536 UTF-8 bytes | Reduce the message size before retrying. |
| 1013 | Temporary unavailability during ticket consumption/socket admission or database authorization checks, a lease confirmation arriving after its 150-second deadline, or three hello attempts requiring authorization re-reads | Retry with backoff and a new ticket. |
| 4401 | Authentication failed, session revoked or expired, renewal ticket from another session, or renewal deadline missed | Refresh authentication if the session remains valid, otherwise sign in; obtain a new ticket. |
| 4403 | Not a member or access revoked | Stop map traffic and remove inaccessible content from the active view; avoid reconnect loops. |
| 4410 | Map archived | Stop socket traffic/mutations and refresh map metadata before attempting access again. |
| 4429 | Socket cap reached at admission or lost-lease reacquisition, or sustained refused-frame/rate-limit abuse | Reduce connections/traffic and reconnect with bounded backoff and a fresh ticket. |

Origin rejection occurs before acceptance: the middleware emits ASGI close 1008, represented by the server as HTTP 403 rather than an upgraded WebSocket close frame. Missing, repeated, `null`, non-ASCII and unlisted Origins are rejected; comparison is case-insensitive against the complete allowed origin (scheme, host and port). Browsers may expose only generic failure. Within the frame budgets, malformed or deeply nested JSON, non-object JSON, missing/non-string or unrecognized message types and invalid ping/presence members receive `error` with `INVALID_PAYLOAD` and `detail`. Missing or non-string type uses detail `A frame needs a string type.`; malformed, deeply nested or non-object JSON uses `A frame must be a JSON object.`. These refusals count toward the 4429 abuse close; otherwise the socket stays open. An invalid submission identity receives an uncorrelated error; a valid identity with an invalid operation receives `op.reject`. Invalid `auth.renew` closes with 4401. Binary/oversize messages close with 1003/1009 without an error or rejection frame.

## WebSocket message envelope

Each application message is one JSON object in a WebSocket text message with a string **type** discriminator; there is no batch envelope. Tables list required fields unless marked optional. UUIDs, kinds and numeric bounds use the definitions above. The socket binds map and actor; clients cannot override them. JSON ping/pong are independent of WebSocket control frames.

**CanonicalOperation** means the complete canonical object defined in Client data model, including result, undo_of_seq, redo_of_seq and created_at. Ack nests it under op; broadcast flattens it alongside type. The specification's abbreviated broadcast list does not permit omission of canonical results.

**PresenceEntry** means <code>{connection_id, user_id, state}</code>. The connection ID is an opaque socket identifier (1–128 characters; currently 32 hexadecimal characters), distinct from operation client_id; user_id is a UUID. Tabs have separate entries. State contains optional selection/editing in rosters, plus optional cursor in live updates; presence entries carry no role.

### Client to server: op.submit

~~~json
{
  "type":"op.submit",
  "client_id":"01900000-0000-7000-8000-000000000010",
  "client_seq":1,
  "kind":"map.update_settings",
  "payload":{"settings_patch":{"theme":"moss"}}
}
~~~

| Field | Type | Meaning |
| --- | --- | --- |
| type | literal op.submit | Submit one content operation. |
| client_id | UUID string | Stable request namespace. |
| client_seq | positive integer | Immutable logical request identity. |
| kind | client operation kind | Directly submittable kind from Operation kinds; restores are server-only. |
| payload | object | Exact payload for this kind. |

Owners/editors may submit; viewers receive FORBIDDEN, counted toward the abuse close. An op.submit whose session is found revoked or expired is refused with close 4401 and no op.reject; the operation service checks the session under database locks before acceptance. The authenticated user supplies actor_id. REST/WS share idempotency: identical replay returns the old canonical operation without another commit or broadcast. Undo/redo use REST endpoints; their results are broadcast.

### Client to server: presence.update

~~~json
{"type":"presence.update","state":{"cursor":{"x":120.5,"y":-40},"selection":[],"editing":null}}
~~~

| Field | Type | Meaning |
| --- | --- | --- |
| type | literal presence.update | Replace presence state and refresh its TTL. |
| state | object | Required; may be empty. Unknown members are rejected. |
| state.cursor | optional object or null | Numeric x/y, each from -10,000,000 through 10,000,000, in map canvas space before pan/zoom. Broadcast only. |
| state.selection | optional UUID array or null | At most 100 selected node IDs. |
| state.editing | optional UUID string or null | Node being edited. |

Identity is server-derived and cannot be supplied by clients. All roles may send presence. Each update replaces state rather than merging it: omitted members are omitted from the replacement, and null explicitly clears a value. Cursors never modify nodes, view state or operation history and are never stored in Redis.

### Client to server: auth.renew

~~~json
{"type":"auth.renew","ticket":"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ"}
~~~

| Field | Type | Meaning |
| --- | --- | --- |
| type | literal auth.renew | Renew this connection's authorization. |
| ticket | string | Fresh 43-character base64url bearer-POST ticket for this connection's map, user and AuthSession. |

Obtain the ticket immediately before sending: its lifetime remains 30 seconds. The server consumes it once, requires the same map, user and AuthSession as the socket, and rechecks account, session, membership and archive state. A ticket from another session closes with 4401. Refresh-token rotation preserves the AuthSession; after a new login, reconnect with a fresh ticket for that session. Success resets the 900-second renewal deadline and sends no acknowledgement; a role change during revalidation separately re-sends hello. Traffic alone does not renew authorization, and renewal does not extend the AuthSession lifetime; session revocation or expiry closes with 4401. Invalid/malformed, expired, reused or wrong-binding tickets and missed deadlines close with 4401; lost membership closes with 4403, archival with 4410. If ticket consumption cannot reach Redis, the server sends `error` with `SERVICE_UNAVAILABLE` and detail `Try auth.renew again.`, keeps the socket open and leaves the deadline unchanged.

### Client to server: ping

~~~json
{"type":"ping"}
~~~

| Field | Type | Meaning |
| --- | --- | --- |
| type | literal ping | Application heartbeat every 25 seconds. |

An admitted ping refreshes the connection's presence TTL and elicits pong. No timestamp, client version or correlation ID is required. Keep the 25-second heartbeat cadence; ping and auth.renew together have a per-connection budget of 1 frame/second, burst 5, in addition to the all-frame budget. Excess frames receive error RATE_LIMITED and count toward the abuse close.

### Server to client: hello

~~~json
{
  "type":"hello",
  "connection_id":"connection-a",
  "version":7,
  "role":"editor",
  "presence":[
    {"connection_id":"connection-a","user_id":"01900000-0000-7000-8000-000000000020","state":{}},
    {"connection_id":"connection-b","user_id":"01900000-0000-7000-8000-000000000021","state":{"selection":[],"editing":null}}
  ]
}
~~~

| Field | Type | Meaning |
| --- | --- | --- |
| type | literal hello | Connection ready; sent again when revalidation detects a changed role. |
| connection_id | string | This connection's presence identifier. |
| version | non-negative integer | Current committed map watermark, not a snapshot. |
| role | owner, editor or viewer | Caller role at authorization. |
| presence | array of PresenceEntry | Current live roster including this connection, ordered by connection ID; no cursors. Empty if the presence store is unavailable. |

A watermark above the local contiguous cursor triggers catch-up. On first load finish the snapshot/socket procedure before applying buffered operations.

### Server to client: op.ack

~~~json
{
  "type":"op.ack",
  "client_id":"01900000-0000-7000-8000-000000000010",
  "client_seq":1,
  "seq":8,
  "op":{
    "seq":8,
    "actor_id":"01900000-0000-7000-8000-000000000020",
    "client_id":"01900000-0000-7000-8000-000000000010",
    "client_seq":1,
    "undo_of_seq":null,
    "redo_of_seq":null,
    "created_at":"2026-11-29T10:20:41.250000Z",
    "kind":"map.update_settings",
    "payload":{"settings_patch":{"theme":"moss"}},
    "result":{"settings":{"theme":"moss"}}
  }
}
~~~

| Field | Type | Meaning |
| --- | --- | --- |
| type | literal op.ack | Acceptance or idempotent replay of a submission. |
| client_id, client_seq | UUID string, positive integer | Submitted identity, equal to corresponding op members. |
| seq | positive integer | Committed sequence, equal to op.seq. |
| op | CanonicalOperation | Full accepted operation and authoritative result. |

Ack may precede/follow broadcast and may report an old sequence on replay. It proves acceptance without allowing the client to skip missing sequences.

### Server to client: op.reject

~~~json
{
  "type":"op.reject",
  "client_id":"01900000-0000-7000-8000-000000000010",
  "client_seq":2,
  "reason":"VERSION_CONFLICT",
  "detail":"The node version has changed.",
  "current":{
    "id":"01900000-0000-7000-8000-000000000002",
    "parent_id":null,
    "position":"V",
    "text":"Accepted title",
    "style":{},
    "version":3
  }
}
~~~

| Field | Type | Meaning |
| --- | --- | --- |
| type | literal op.reject | Definite rejection of this submission. |
| client_id, client_seq | UUID string, positive integer | Rejected request identity. |
| reason | shared reason string | Machine-readable reason from Rejections and recovery. |
| detail | string | Explanation. |
| current | optional NodeState or LinkState or null | Current conflict row. |
| limit, maximum | optional string or null, integer or null | Configured limit name and active maximum on limit failures; omitted when unavailable. |

Socket rejection has no HTTP status/Problem Details wrapper and allocates no sequence. Preserve drafts, remove the rejected optimistic effect and rebase. Use current as conflict context without advancing the cursor or overwriting newer canonical data; repair state through contiguous operations/snapshot. Revised intents need fresh identities. Limits/throttles use LIMIT_EXCEEDED/RATE_LIMITED; the operation rate-limit detail says `Too many operations; retry in <seconds> s.` (three decimal places), with no separate retry-delay field. Pause operation sends for at least that delay before retrying unchanged submissions, including idempotent replays; pace retries rather than repeatedly resending the whole queue. An unavailable Redis limiter rejects an identified submission with SERVICE_UNAVAILABLE and keeps the socket open; retry the unchanged request with backoff. After the frame budgets, operation admission follows identity validation, the authorization gate and the owner/editor check, but precedes full operation validation. Frame-budget exhaustion sends an uncorrelated error RATE_LIMITED instead of op.reject, even if the frame contains a valid submission identity.

### Server to client: op.broadcast

~~~json
{
  "type":"op.broadcast",
  "seq":8,
  "actor_id":"01900000-0000-7000-8000-000000000020",
  "client_id":"01900000-0000-7000-8000-000000000010",
  "client_seq":1,
  "undo_of_seq":null,
  "redo_of_seq":null,
  "created_at":"2026-11-29T10:20:41.250000Z",
  "kind":"map.update_settings",
  "payload":{"settings_patch":{"theme":"moss"}},
  "result":{"settings":{"theme":"moss"}}
}
~~~

| Field | Type | Meaning |
| --- | --- | --- |
| type | literal op.broadcast | Committed operation, including the sender's own. |
| seq | positive integer | Map sequence and application deduplication key. |
| actor_id | UUID string | Responsible actor. |
| client_id, client_seq | UUID string or null, positive integer or null | Original identity; may be null for server-created operations. |
| undo_of_seq, redo_of_seq | positive integer or null | Canonical undo/redo references. |
| created_at | RFC 3339 UTC string | Commit time on the server clock, six fractional digits, `Z` suffix. Informational: order by seq. |
| kind | canonical kind | Includes restore kinds produced by undo/redo. |
| payload | object | Canonical payload; inverse text/label payloads may omit prev_version. |
| result | object | Full per-kind result, including rebalances, merged documents and restored rows. |

Remove type to get the canonical object carried by ack and REST. Never reconstruct results by rerunning submitted operations locally. Every path publishes from transaction.on_commit, including REST, WS, undo and redo. Broadcast confirms an existing commit, not another commit.

### Server to client: presence.snapshot

~~~json
{
  "type":"presence.snapshot",
  "presence":[
    {"connection_id":"connection-b","user_id":"01900000-0000-7000-8000-000000000021","state":{"selection":[],"editing":null}}
  ]
}
~~~

| Field | Type | Meaning |
| --- | --- | --- |
| type | literal presence.snapshot | Current roster snapshot. |
| presence | array of PresenceEntry | Replace local roster, keyed by connection, not user; may be empty. |

Snapshots contain no cursors. Preserve a cursor only for a still-listed connection with a fresh local cursor observation. Initial membership also arrives in hello. On join and successful presence removal at disconnect, the server sends a snapshot to the other sockets, excluding the originating connection. There is no periodic snapshot or snapshot on TTL expiry/ping.

### Server to client: presence.update

~~~json
{
  "type":"presence.update",
  "connection_id":"connection-b",
  "user_id":"01900000-0000-7000-8000-000000000021",
  "state":{"cursor":{"x":120.5,"y":-40},"selection":[],"editing":null}
}
~~~

| Field | Type | Meaning |
| --- | --- | --- |
| type | literal presence.update | Transient event outside map sequencing. |
| connection_id | string | Affected socket's opaque identity. |
| user_id | UUID string | Server-derived user. |
| state | object | Replacement state, with the same optional members and bounds as the client state; cursor included when supplied. |

An accepted presence.update is sent only to the other sockets, never echoed to its sender. There are no action/upsert/remove fields or role-change presence events. Joins and departures use presence.snapshot. Pings refresh Redis TTL without broadcasting. Expire remote presence locally after 30 seconds without an observation. Presence has no seq and never advances canonical state.

### Server to client: pong

~~~json
{"type":"pong","version":8}
~~~

| Field | Type | Meaning |
| --- | --- | --- |
| type | literal pong | Application heartbeat response. |
| version | non-negative integer | Current committed map version, not last delivered broadcast. |

A higher watermark triggers catch-up even with an empty ordering buffer, recovering a lost final broadcast.

### Server to client: error

~~~json
{"type":"error","reason":"RATE_LIMITED","detail":"Too many presence updates; retry in 0.100 s."}
~~~

| Field | Type | Meaning |
| --- | --- | --- |
| type | literal error | Connection/message failure without correlated submission. |
| reason | shared reason string | The consumer emits INVALID_PAYLOAD, RATE_LIMITED or SERVICE_UNAVAILABLE. |
| detail | string | Required explanation. |

Uncorrelated errors do not establish whether an outstanding operation committed. Retain unresolved submissions until canonical evidence/identical replay settles them. For presence RATE_LIMITED, wait at least the `retry in <seconds> s` delay in detail before sending further presence updates; coalesce pending state to the latest update. RATE_LIMITED also reports exhaustion of the all-frame or shared ping/auth.renew budgets before the handler runs; reduce traffic and use bounded backoff for those errors, which carry no advertised delay. SERVICE_UNAVAILABLE can report a dropped presence update or failed renewal ticket consumption. Handle closure even without an error frame; STALE_MAP comes from REST catch-up and requires snapshot reload/rebase.

## Canonical deduplication, ordering and watermarks

Keep canonical state at the last **contiguous** version, a seq-keyed buffer, and immutable unresolved submissions. Feed ack, broadcast, REST mutation responses and catch-up into one canonical ingestion path. Match local requests by actor plus (client_id, client_seq) within the map; deduplicate application by seq.

* At or below the cursor: do not apply again, but settle matching pending requests whose effect is already incorporated or snapshot-covered.
* At cursor + 1: apply canonical payload/result once, advance and drain consecutive buffered operations.
* Above cursor + 1: buffer and start a gap timer. A gap lasting **more than 500 ms** triggers GET <code>/api/v1/maps/{map_id}/operations/?since=&lt;version&gt;</code>. Later reordered arrivals do not restart that timer. Catch-up enters the same deduplicating buffer.
* A hello/pong watermark above the cursor triggers catch-up immediately. The 500 ms delay applies to delivery gaps, not watermarks. Coalesce overlapping requests and page from the advancing contiguous cursor.
* Never advance from a watermark, rejection current, presence or optimistic edit. Cross-worker reordering, duplicates and lost events must be tolerated.

Mark a request accepted on ack or own broadcast, retaining its reconciliation record until its effect is incorporated or snapshot-covered. Then remove its optimistic effect and replay remaining intents over canonical state. This prevents double application and temporary rollback while an accepted operation waits behind a gap. Do not depend on receiving both messages or on ack arriving first.

Pages hold at most 500 operations; lag above 2,000 yields STALE_MAP. Follow next using same-origin authenticated requests. Never skip to a watermark. Publication is not exactly-once or durable delivery; the database log and snapshots provide recovery.

## Snapshot/socket race and reconnect

For initial load or snapshot replacement, authorize/open the socket **first**, buffer broadcasts, then fetch the REST snapshot. Atomically install snapshot and version. Drop buffered operations at or below snapshot.version, reconciling local identities they carry, then ingest the rest in sequence order. Compare known hello/pong watermarks and catch up gaps. This covers commits between socket opening and snapshot reading without double application. If the socket fails during loading, reconnect/catch up; a snapshot alone does not establish a live subscription.

Reconnect with a new ticket, resume buffering and catch up from the last contiguous cursor **before** resending unresolved submissions. On STALE_MAP replace the snapshot using the same open-first procedure. Resend each unacked submission with its exact original client_id, client_seq, kind and payload. Identical replay is charged against the operation buckets like new work and, once admitted, acknowledges the stored operation without another commit/publication. Honor each RATE_LIMITED detail delay before resending. An immediate reconnect resend of up to 50 unacked submissions is protected by the one-second operation/presence refusal grace below; refused requests remain unresolved and must be retried after the delay. A lost ack needs no resend if an own broadcast settled the request.

Use the optimistic reconciliation algorithm above for conflicts, rebase, delete boundaries and aged creation IDs. Never assign a new request identity merely because the socket failed. Snapshots contain no submission identities: uncertain outcomes still need identical replay even when their effects may be snapshot-covered. Serialize dependent writes, keep at most 50 unacked submissions and pause new sends during recovery/lost authorization.

## Revocation and in-place role downgrade

Authorization governs reads and writes. Membership removal/role changes, account deactivation, logout, session revocation and map archival rewrite opaque random 128-bit revocation tokens per user/map in Redis after commit, before publishing invalidations to user.{id} or map.{id} groups. Tokens have a seven-day TTL; they are not counters. Missing tokens are established before the PostgreSQL access check and cached with its result. Every outbound message except error passes the authorization gate: hello (including initial and role-change hellos), pong, op.ack, every op.reject, op.broadcast, presence.snapshot and presence.update. The gate compares the tokens and re-reads PostgreSQL when they differ, either token is missing, Redis is unreadable or cached authorization is 60 seconds old. A missing token means unknown, never unchanged. Operation submission and valid ping/presence updates also use the gate; invalidation events and renewal force revalidation. A lost group event alone does not bypass the token check. The authorization gate rechecks the lease after its awaits; operation submissions and presence updates recheck it before applying an operation or relaying presence.

Hello gathers presence before the final gate, then sends without intervening awaited work. If the gate re-reads authorization, hello is rebuilt with the current state; after three such unsuccessful attempts the socket closes with 1013. Role-change hellos use the same gate after the revalidation lock is released.

There remains a window between commit and the token rewrite. A failed rewrite attempts to delete the token so the next gate must re-read PostgreSQL. If the committing process dies before rewriting, or Redis accepts reads but rejects both rewrite and deletion, the 60-second periodic re-read provides recovery. A message already past the gate can still be sent because the gate and send are not atomic with revocation. Operation writes recheck access and the socket session under database locks. REST submission, undo and redo likewise recheck the caller's session inside the transaction: a committed logout, password change/reset or session expiry before application returns 401 AUTHENTICATION_FAILED and commits no operation. A database failure during socket revalidation closes with 1013.

Membership changes and operation authorization serialize on workspace/map rows: no op is accepted after committed removal. Revoked membership closes with 4403, ended session/deactivated account with 4401, archival with 4410. Previously accepted operations remain committed; recover outcomes through authorized replay/catch-up if access is restored.

An editor downgraded to viewer stays connected for broadcasts, presence, ping and renewal; further op.submit is forbidden. Revalidation detects the role change and re-sends hello with the same connection_id, refreshed role, version and presence. Use that role to update editing permissions; other users' presence entries contain no role. FORBIDDEN must disable editing while permissions refresh. Preserve drafts instead of submitting them under viewer access.

## Realtime limits and frame size

Domain limits above apply equally to REST/socket operations: defaults are 10,000 live nodes, depth 256, 20,000 live links, 1,000 maps/workspace, 2,000 text characters, 200 label characters, style/settings JSON 4,096/8,192 bytes. Preferences JSON is capped at 8,192 bytes outside operation transport. Operation limit failures use LIMIT_EXCEEDED.

| Resource | Limit and behavior |
| --- | --- |
| Open sockets | 10/user across maps/tabs; excess closes with 4429. A lost lease is re-taken only below this limit; otherwise the socket closes with 4429. |
| All inbound frames | Per-connection in-memory token bucket: 40 frames/second, burst 80, checked after binary/size checks and before JSON parsing or Redis/PostgreSQL work. Exhaustion sends error RATE_LIMITED. |
| Control messages | ping and auth.renew share an additional per-connection in-memory token bucket: 1 frame/second, burst 5, checked after type dispatch and before handler validation/work. Exhaustion sends error RATE_LIMITED. |
| Operations | Atomic Redis token buckets: 20 ops/second, burst 50 per user shared by REST submissions/undo/redo and WS, plus the same limits per WS connection. Exhaustion is RATE_LIMITED. |
| Presence | Token bucket: 10 updates/second/connection, burst 10; throttle cursors to at most 10 Hz. Exhaustion sends error RATE_LIMITED. |
| Rate-limit abuse | 50 counted refusals combined in a rolling 10-second window close with 4429. Operation/presence bucket refusals within 1 second (RATE_LIMIT_GRACE_SECONDS) of the first refusal in a run do not count. A run ends only after no refusal for RATE_LIMIT_GRACE_SECONDS and the advertised retry time has passed; admitted operations do not end or restart it. In-flight frames and an immediate reconnect resend of up to 50 unacked submissions are refused without counting during that grace; refusals apply no work and consume no tokens. All-frame/control-budget refusals, malformed or deeply nested JSON, missing/non-string/unknown type, invalid ping/presence members, invalid submission identity and viewer op.submit count immediately. Operation-bucket exhaustion reaching the threshold closes before op.reject; error-based refusals and viewer rejections send their response first if still permitted. Full operation validation rejections do not themselves increment this counter. |
| Unacked submissions | Client maximum 50; queue further intents without sending until capacity is available. |
| WS frame | 65,536 bytes (64 KiB), enforced by uvicorn --ws-max-size 65536 and an inbound consumer UTF-8 byte check; oversize closes with 1009. One JSON object per text message; no batch or oversized-operation splitting format. |
| REST body | 262,144 bytes (256 KiB), separate from socket cap. |
| Heartbeat/silence | Ping every 25 seconds; silence closes after 60 seconds. |
| Ticket/renewal | Ticket lifetime 30 seconds; renew with the same AuthSession at least every 15 minutes. Session revocation or expiry closes with 4401 independently of renewal. |
| Ticket issuance | 60 requests/minute/user, separate from the operation buckets. |
| Authorization/socket lease | Revalidate at least every 60 seconds; socket-count leases last 150 seconds and refresh on revalidation. The socket measures the deadline from before each acquire or refresh call, using the same millisecond lease duration it sends to Redis less 1 ms, so the local deadline never passes the Redis expiry. Presence insertion and presence announcements also require a held lease; disconnect removal notices are always sent. The watchdog enforces the lease deadline independently of the 60-second authorization re-read; a confirmation arriving after the deadline closes with 1013 (4429 if a lost slot cannot be re-taken at capacity). The authorization gate rechecks the lease after its authorization awaits and before allowing traffic. |
| Presence TTL | 30 seconds per connection entry. |

These are defaults from `backend/config/settings/base.py` (environment-backed values are defined in `backend/config/env.py`); deployments may override them. REST operation admission uses the shared user bucket with no additional sliding-window operation throttle. Retries/replays respect admission limits. There is no socket retry_after field or fixed backoff interval. The frame-size cap may close before JSON parsing without error/op.reject; frame-budget refusals send error RATE_LIMITED. Recover large server-generated results through REST if socket delivery fails; no chunked canonical format is defined. Redis limiter failures reject operations with SERVICE_UNAVAILABLE; presence-store failures are best effort (empty rosters or dropped updates), and Redis socket-lease refresh failures are logged, with close 1013 at the lease deadline unless the lease can be re-confirmed.

## Presence lifecycle and expiry

Successful connections join the roster represented by hello.presence and presence.snapshot. Presence updates replace selection/editing/cursor state. Disconnect removes the entry and publishes a roster snapshot when the presence store is available; abrupt departures expire without a beat sweeper or expiry notification.

Redis presence:{map_id} has one hash field per connection ID with per-field expiry via HSETEX/HPEXPIRE, TTL 30 seconds. Presence updates replace stored selection/editing state and refresh expiry; pings refresh expiry or rejoin an expired entry without notifying peers. Multiple tabs have distinct entries/lifetimes. Track local last-heard time per remote connection: snapshot listings and state updates refresh it. Drop entries after 30 seconds without observation even if their Redis TTL is being refreshed silently by pings.

Cursors are broadcast **without being stored**, including in Redis. Snapshots, reconnects and pings do not recover old cursors. Clear cursors after 30 seconds without a cursor observation even if roster heartbeats continue. Presence never enters history, advances map version, participates in undo or persists collapsed state.

## Worked two-client realtime sequence

Alice is an editor and Bob a viewer, both initially without canonical state.

| Step | Traffic/event | Outcome |
| --- | --- | --- |
| 1 | Each POSTs a ticket, connects with that distinct ticket and receives hello version 7. | Both buffer broadcasts and have separate presence entries. |
| 2 | Alice submits the settings example, client_seq 1; it commits as 8 while Bob's snapshot loads. | Alice receives canonical ack 8; Bob buffers broadcast 8. |
| 3 | Bob's snapshot returns version 8/theme moss; Alice's earlier snapshot was version 7. | Bob drops buffered 8. Alice applies ack 8 once, ignores later own broadcast 8. Both reach 8. |
| 4 | Authorized writes commit as 9 and 10; Bob receives 10 first. | He buffers 10; after a gap over 500 ms GETs operations/?since=8, applies 9 then 10, ignores late duplicate 9. |
| 5 | Seq 11 commits but Bob misses the final broadcast. Next ping receives pong version 11. | He immediately catches up from 10 despite an empty buffer, reaching 11. |
| 6 | Alice's client_seq 4 commits as 12; socket drops before ack/broadcast. | She keeps the exact body/identity without assuming rejection. |
| 7 | Alice gets a fresh ticket, reconnects and catches up from 11. | Her own 12 settles the request. If unresolved, identical resend returns ack 12 without another commit/broadcast. |
| 8 | Bob publishes a cursor then disconnects abruptly. | Alice expires Bob's entry/cursor after 30 seconds without observation; no op is created. |
| 9 | Alice is downgraded to viewer. | Revalidation re-sends hello with role viewer; socket stays open for reads/presence. A new submission gets FORBIDDEN; its optimistic effect is removed during rebase. |
| 10 | Alice's membership is removed. | Outbound content stops and socket closes with 4403. She stops reconnecting until access is restored. |

One canonical ingestion path handles this sequence. Arrival order, presence membership and reconnection never replace the contiguous sequence cursor.

## Unspecified behavior

The following is deliberately left undefined by the current implementation; do not build on it.

* Behavior at counter exhaustion (`seq`, row versions, `client_seq`).
* Retention of history and idempotency records, and whether a very old `client_id` and `client_seq` pair can still be replayed.
* Catch-up polling frequency.
* Display defaults for absent style and settings keys.
* Publication order to subscribers across workers (see the scope section).
