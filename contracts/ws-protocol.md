# Lattice operation protocol

## Scope and availability

This document describes shared map operations and the client reconciliation behavior implied by the current server. REST submission, snapshot loading, catch-up, history, undo and redo exist today. WebSocket transport, presence and realtime tickets are planned and **not yet available**. Their paths, messages, authentication exchange, delivery guarantees and limits are not specified here. There is no implemented WebSocket message envelope to use.

The operation service publishes committed canonical operations to an extension point, but the configured default sink discards them. Today clients discover other members' changes through REST catch-up. A successful commit remains successful if the sink fails; publication order across workers is not guaranteed. Do not treat publication as a second commit or require it to confirm a REST response.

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

Every canonical operation has all of `{seq, actor_id, client_id, client_seq, undo_of_seq, redo_of_seq, kind, payload, result}`. Normal submissions have null undo/redo references. Undo sets `undo_of_seq` to its target; redo sets `redo_of_seq` to the undo it reverses. The other reference is null. Server-created operations may have null `client_id` and `client_seq`; REST undo/redo preserve the identity from their request. Canonical text/label inverse payloads omit `prev_version`, so consumers must accept both payload variants. Canonical operations do not expose timestamps, the stored inverse, preimages or field stamps.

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
| `AUTHENTICATION_FAILED` | 401 | Renew authentication or sign in, then reconcile before retrying uncertain writes. |
| `INVALID_CREDENTIALS` | 401 for login; 422 for wrong current password | Account action: correct credentials; this is not an operation conflict. |
| `INVALID_TOKEN` | 422 | Account/invitation action: obtain a valid link or invitation; do not interpret this as a row version conflict. |
| `CSRF_FAILED` | 403 | Correct the request origin/CSRF proof for the affected account flow. |
| `EMAIL_NOT_VERIFIED` | 403 | Complete email verification before the protected action. |
| `METHOD_NOT_ALLOWED` | 405 | Use the method listed for the route. |
| `NOT_ACCEPTABLE` | 406 | Request an available response representation. |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | Send a supported request content type, normally `application/json`. |
| `INTERNAL_ERROR` | 500 | Preserve pending intent; resolve uncertain commits with identical replay/catch-up and retry with backoff. |
| `SERVICE_UNAVAILABLE` | 503 | Retry identical requests with backoff; this includes operation lock and statement timeouts, deadlock or serialization aborts, and an unavailable throttle store. There is no distinct map-busy reason. The aborted transaction is rolled back; retry the identical request, which idempotent replay makes safe. |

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
* POST submission, undo and redo share the per-user `operations` throttle: 50 requests per 2 seconds (a sliding window), including requests on different maps and replay attempts. Only admitted requests are counted. GET operation paging and snapshot loading have no operation-specific throttle.
* Operation transaction settings: lock timeout 2,000 ms; statement timeout 5,000 ms. Exceeding either is 503 `SERVICE_UNAVAILABLE`.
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

## Unspecified behavior

The following is deliberately left undefined by the current implementation; do not build on it.

* Behavior at counter exhaustion (`seq`, row versions, `client_seq`).
* Retention of history and idempotency records, and whether a very old `client_id` and `client_seq` pair can still be replayed.
* Catch-up polling frequency.
* Display defaults for absent style and settings keys.
* Publication order to subscribers across workers (see the scope section).
* Presence, tickets and every WebSocket message: planned, with no contract yet.
