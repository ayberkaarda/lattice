# Architecture decision records

Each record states its context, the decision and its consequences. A record is changed only by a later record or, for a deliberate amendment, in the same pull request as the code it describes.

| ADR | Title | Status |
| --- | ----- | ------ |
| [0001](0001-monorepo.md) | Keep the project in a monorepo | Accepted |
| [0002](0002-asgi-stack.md) | Serve Django through ASGI on Uvicorn | Accepted |
| [0003](0003-authentication-and-sessions.md) | Short-lived access tokens with a rotating refresh cookie bound to a session | Accepted |
| [0004](0004-rate-limiting.md) | Rate limit with an atomic Redis sliding window | Accepted; superseded in part by 0016 |
| [0005](0005-workspace-ownership.md) | Ownership is a set of owner memberships guarded by a lock and a trigger | Accepted |
| [0006](0006-invitations.md) | Email invitations bound to an address, issued by the mail task | Accepted |
| [0007](0007-signal-stores.md) | Hold client state in signal stores | Accepted |
| [0008](0008-ui-kit.md) | Build the UI kit in-house on headless primitives and design tokens | Accepted |
| [0009](0009-edge-proxy-and-csp.md) | Serve the app and API from one origin through an nginx edge with a nonce-based CSP | Accepted |
| [0010](0010-browser-session-handling.md) | Keep the session in memory, coordinated across tabs, with explicit session boundaries | Accepted |
| [0011](0011-server-authoritative-concurrency.md) | Optimistic, server-authoritative concurrency without CRDT or operational transform | Accepted |
| [0012](0012-fractional-ordering-keys.md) | Order siblings with fractional keys chosen by the server from anchors | Accepted |
| [0013](0013-undo-from-the-log.md) | Derive undo and redo from the append-only operation log | Accepted |
| [0014](0014-client-supplied-uuidv7-ids.md) | Let clients choose UUIDv7 ids for new rows, within a freshness window | Accepted |
| [0015](0015-realtime-tickets-and-revocation.md) | Authenticate and revoke realtime sockets with one-time tickets | Accepted |
| [0016](0016-shared-token-bucket.md) | Share atomic Redis token buckets across REST and realtime operations | Accepted |
| [0017](0017-client-reconciliation-and-svg-canvas.md) | Reconcile the client document from canonical state plus pending intents, and draw the map as measured SVG | Accepted |
| [0018](0018-release-decisions-and-accepted-deviations.md) | Release decisions and accepted deviations from the specification | Accepted |
| [0019](0019-single-step-ownership-transfer.md) | Single-step ownership transfer | Accepted |

## Topics and where they are decided

The engineering specification Lattice was built from asked for a record of the following topics. The specification is not published here; ADR 0018 lists where the shipped code differs from it.

| Topic | ADRs |
| ----- | ---- |
| Monorepo | [0001](0001-monorepo.md) |
| ASGI and Channels | [0002](0002-asgi-stack.md) (ASGI on Uvicorn), [0015](0015-realtime-tickets-and-revocation.md) (the Channels consumer), [0018](0018-release-decisions-and-accepted-deviations.md) ("Topics recorded elsewhere": why realtime runs on Channels in the same application) |
| Optimistic concurrency | [0011](0011-server-authoritative-concurrency.md), [0017](0017-client-reconciliation-and-svg-canvas.md) (client side), [0014](0014-client-supplied-uuidv7-ids.md) (idempotent creates) |
| SignalStore | [0007](0007-signal-stores.md), [0017](0017-client-reconciliation-and-svg-canvas.md) (the map store) |
| SVG vs Canvas | [0017](0017-client-reconciliation-and-svg-canvas.md), [0018](0018-release-decisions-and-accepted-deviations.md) ("Topics recorded elsewhere") |
| No CRDT | [0011](0011-server-authoritative-concurrency.md) |
| Throttling | [0004](0004-rate-limiting.md) (sliding window), [0016](0016-shared-token-bucket.md) (shared token bucket) |
| Realtime tickets and revocation | [0015](0015-realtime-tickets-and-revocation.md) |
