# ADR 0013: Derive undo and redo from the append-only operation log

- **Status:** Accepted
- **Date:** 2026-11-26

## Context

Undo in a shared map must reverse a user's own change without destroying what others did since, must survive reconnects and several tabs, and must behave the same on every client. A client-side undo stack is lost on reload and cannot know about other members' edits.

## Decision

Undo and redo are server operations computed from the log, per user and map. When an operation is applied, the server stores its inverse and the previous values and last-writer stamps of the fields it wrote. Undo selects the user's latest eligible operation (among the last 100 normal and redo operations that no undo references); redo selects the latest undo issued after the user's last normal operation and not yet redone. The client names the target it expects (`expected_target_seq`) and a different target is `UNDO_CONFLICT`. The server refuses to undo when a field the target wrote has since been written by someone else, and an inverse that deletes a subtree may remove only the rows the reversed operation created or restored, and only if nothing was added to them since. A successful undo or redo is a new log entry with its own sequence number; history is never rewritten.

## Consequences

- Undo is consistent across devices and reloads, and never silently overwrites or deletes another member's work.
- A conflicting undo fails with a sub-reason instead of choosing an older target, so users sometimes cannot undo.
- The log stores inverses and preimages, which makes it larger, and they are internal and not part of the client contract.
- Undo depth is bounded (100), and redo is cleared by the user's next normal edit.
