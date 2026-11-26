# ADR 0012: Order siblings with fractional keys chosen by the server from anchors

- **Status:** Accepted
- **Date:** 2026-11-26

## Context

Children of a node have a user-defined order, and users insert, move, undo, and restore concurrently. Integer indexes would renumber siblings on every insert and conflict whenever two users act at once. Letting clients compute keys would spread the ordering rules across clients and let a faulty client write keys that break the invariants.

## Decision

Each node stores a `position` key, a non-empty base-62 string of at most 64 characters that never ends in `0`, compared byte-wise (the database uses `COLLATE "C"`, and JavaScript string comparison agrees). A client never sends a key. It sends `after_id`, the live sibling to insert after, or null for first. The server generates a key between that sibling and the next one under the map lock. When a new key would exceed the length limit, the server rewrites the keys of the siblings in the same transaction and reports each new key and version in the result. An anchor that is not a live sibling is rejected with `INVALID_ANCHOR`; when an undo or redo restores a node whose recorded anchor is gone, it falls back to first.

## Consequences

- Inserting and moving usually write one row.
- Clients cannot corrupt ordering and need no key arithmetic, but must apply the rebalanced keys from results.
- A rebalance bumps the versions of unrelated siblings, which can invalidate a pending edit of one of them.
- Keys are opaque strings that clients sort byte-wise; they are not stable positions.
