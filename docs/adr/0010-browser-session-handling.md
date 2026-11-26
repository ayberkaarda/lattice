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

## Consequences

- A script injected into the page cannot read a stored token, though it can still act while the page is open.
- A reload loses a pending invitation token for a signed-out visitor, who must open the email link again.
- Browsers without Web Locks rely on the server's rotation lock and grace window.
- Session logic is concentrated in `core/auth`, which every feature depends on.
