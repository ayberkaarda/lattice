# ADR 0010: Keep the session in memory, coordinated across tabs, with explicit session boundaries

- **Status:** Accepted
- **Date:** 2026-11-26

## Context

The backend issues a short-lived access token and rotates a refresh cookie (ADR 0003). In the browser, tokens in script-readable storage are exposed to injected scripts, several tabs may refresh at once and trip reuse detection, requests can outlive the session they started under, and email links carry one-time secrets that must not leak through server logs, `Referer`, or history.

## Decision

- The access token is held only in memory and restored on start by a silent refresh using the cookie.
- One refresh runs at a time per tab (single flight), and across tabs under a Web Lock; tabs share tokens and sign-in, sign-out, and profile events over a `BroadcastChannel`, never through storage.
- Every request is bound to the session generation it was sent in. If the session ends or changes account first, its outcome is discarded as `SESSION_CHANGED` and nothing is retried under the new session.
- Every API response is checked by a runtime guard before use.
- One-time tokens in email links stay in the URL fragment. The page keeps the token in memory and removes the fragment from the address bar. When a signed-out visitor must sign in first, the token is held in memory only for the same tab and never placed in the `returnUrl` query; `returnUrl` is accepted only as an in-app path.

## Numbered hand-overs under the refresh lock

Phase 5 found that a tab could be granted the refresh lock before the previous holder's `BroadcastChannel` message arrived, see a stale token, and rotate a second time. Every change of the refresh cookie (refresh, sign-in, password change or reset, sign-out) is therefore handed over inside the lock:

- The holder numbers the change (`generation`), posts it, and takes a Web Lock named `lattice-auth-generation:<n>` (shared mode) before it releases the refresh lock. Every tab that receives the change takes the same marker, and a tab keeps only its newest one.
- The next holder reads the held lock names first. The lock manager orders that read after the previous release, so it sees the newest generation. If the tab has not applied it, the tab asks other tabs to repeat their last hand-over (`state-request`) and waits for it, with a 2 second fallback.
- Messages with an older generation than the one applied are dropped. A token message always carries the account; a token for another account starts a new session (epoch change) instead of replacing the token, and a password change is not sent if the session state is unknown or changed.
- A new tab adopts a handed-over session only if its access token has not expired, and confirms it with the server before start-up ends.
- Accepted residual: if the only tab that knew a change closes before any other tab received it, the next holder finds no marker and refreshes again. The server's grace window for a recent refresh token covers that one serialized extra refresh. Also accepted: if the server confirmation of an adopted session fails for a transient reason (offline, 5xx), the tab keeps the adopted session; the server still authorizes every request, and a 401 refreshes or signs out. Both residuals are recorded in ADR 0018.

## Consequences

- A script injected into the page cannot read a stored token, though it can still act while the page is open.
- A reload loses a pending invitation token for a signed-out visitor, who must open the email link again.
- Browsers without Web Locks rely on the server's rotation lock and grace window.
- Session logic is concentrated in `core/auth`, which every feature depends on.
