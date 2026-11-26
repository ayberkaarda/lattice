# ADR 0014: Let clients choose UUIDv7 ids for new rows, within a freshness window

- **Status:** Accepted
- **Date:** 2026-11-26

## Context

A client creating a node or link wants to show it, attach children to it, and retry the request after a lost response without knowing whether the first attempt committed. If the server chose the id, the client could not refer to the new row before the answer arrived and a retry could create a duplicate. Accepting arbitrary client ids, however, would let a client probe whether an id exists in someone else's map.

## Decision

New node and link ids are UUIDv7 values chosen by the client. The server accepts one only if its embedded timestamp is no more than 24 hours older and no more than 5 minutes ahead of server time and no row in any map already uses it. All other cases get the same 422 `INVALID_PAYLOAD` answer with one message, so a rejection does not reveal whether the id was stale or occupied, and an id older than the window is refused before it is looked up. Together with the request identity (`client_id`, `client_seq`) this makes creation idempotent: an identical retry returns the stored operation, which is answered before the freshness check. Ids of existing rows and `client_id` may be any UUID.

## Consequences

- Clients can build subtrees optimistically and retry safely.
- A create that was accepted still replays idempotently after the window. A create that was never accepted and is older than the window is rejected, and the client must mint a new id and a new request identity; a client with a badly wrong clock gets rejections.
- Accepted residual risk: within the freshness window, the occupancy of a known fresh id is observable. Someone who already knows an id minted in the last 24 hours can submit a create with it and tell "taken" (rejected) from "free" (accepted, which also takes the id). The exposure is limited to ids the caller already knows: a UUIDv7 carries 74 random bits, so ids cannot be guessed or enumerated, and an id older than the window reveals nothing. It does not expose content of another map, only that an id is in use.
- The window values are server settings and can be tuned without a contract change.
