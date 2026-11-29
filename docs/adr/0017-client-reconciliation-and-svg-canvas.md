# ADR 0017: Reconcile the client document from canonical state plus pending intents, and draw the map as measured SVG

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

The server is authoritative per field and orders every change by `seq` (ADR 0011). The editor must feel instant, stay correct when its own submissions are rejected or reordered by other users' changes, and survive disconnects. It must also show a large tree smoothly, stay accessible, run under a strict CSP, and export an image that looks like the screen.

## Decision

- **Canonical plus pending replay.** The store keeps the canonical document, built only from server operations applied in `seq` order, and a list of pending local intents. The document on screen is the canonical one with the pending intents replayed on top through the same reducer family that applies canonical operations. When an acknowledgement, a broadcast, a rejection, or a catch-up arrives, the canonical document changes and the projection is rebuilt. Intents that no longer apply (the parent was deleted, the text changed) are dropped and reported, never forced.
- **One submission in flight.** The queue sends a single operation at a time and fills in `prev_version` and `base_seq` when it sends. It matches the reply by `(client_id, client_seq)`. After a reconnect it catches up first, then resends the identical body, which the server's idempotency makes safe.
- **SVG with measured text, no foreignObject.** The canvas is one `<svg>`. Text is wrapped using canvas text metrics for the loaded fonts, so layout does not depend on the DOM, and the same widths feed the layout, the culling bounds, and the PNG. Nodes are plain SVG elements with attributes from allowlists. Nothing is injected as HTML, and `foreignObject` is not used.
- **Client-side PNG export.** The PNG is drawn in the browser from a clone of the SVG with computed styles inlined as presentation attributes and fonts embedded as `data:` URLs, so the CSP needs no relaxation, no server renderer is needed, and the image works offline. Markdown and JSON stay server exports.

## Consequences

- Local edits show at once, and a conflict resolves the same way for everyone because the server's order is the only order. The cost is that the projection is recomputed from the canonical document on every change, which the pending list's small size keeps cheap.
- One operation in flight limits throughput to one round trip per change; typing is batched by the text editor, and the shared rate limit (ADR 0016) is not approached in normal use.
- Canvas measurement must use the same fonts as the SVG text. The font set is loaded before the first layout, and a browser-mode test compares both widths.
- SVG gives crisp scaling, per-node accessibility hooks, and a direct source for export, but it needs viewport culling and a low-zoom fallback to stay fast on large maps.
- The PNG path depends on browser canvas limits, so very large maps are exported at a reduced scale.
