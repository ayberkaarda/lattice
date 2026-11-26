# ADR 0011: Optimistic, server-authoritative concurrency without CRDT or operational transform

- **Status:** Accepted
- **Date:** 2026-11-26

## Context

Several members edit one map at the same time. The data is a tree with a few kinds of fields (text, style keys, parent and order, links, settings). The team needs predictable conflict behavior, a simple server, and clients that can show edits immediately and recover from rejection. CRDTs and operational transform solve convergence without a central authority, but they add metadata, merge logic on every client, and behavior that is hard to explain to users and to test.

## Decision

The server is the single authority. All changes for a map are applied one at a time under one lock per map, in the order they arrive, and each accepted change receives the next sequence number of an append-only log. Conflict rules are chosen per field. Text and link labels carry the row version the client edited and are rejected with `VERSION_CONFLICT` when stale. Style and settings are merge patches where the last writer wins per key. A move applies the requested placement to the current tree. A delete carries the map version the user saw and is rejected with `SUBTREE_CHANGED` if anything in the subtree changed since. Clients apply their own edits optimistically, keep drafts on rejection, and converge by applying the log in order.

## Consequences

- Behavior is deterministic and can be described per operation and tested against one state machine.
- A user can lose a race on text and has to merge; the rejection carries the current state to help.
- All writes to one map are serialized, which is acceptable for the expected size and rate of edits but caps throughput per map.
- There is no offline merging of long divergent histories; a client that falls too far behind reloads a snapshot.
