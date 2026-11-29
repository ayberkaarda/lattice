# ADR 0009: Serve the app and API from one origin through an nginx edge with a nonce-based CSP

- **Status:** Accepted
- **Date:** 2026-11-26

## Context

The refresh cookie is `__Host-` prefixed and `SameSite=Strict`, which works best when the app and the API share an origin. The single-page app must be served with a Content-Security-Policy that forbids inline scripts, yet Angular adds styles at runtime. Header ownership must be unambiguous so that no response gets conflicting policies.

## Decision

Run nginx as an unprivileged edge that serves the production Angular build and proxies `/api`, `/ws`, `/healthz`, and `/readyz` to the backend, terminating TLS (1.2 and 1.3). The HTML document gets a CSP with `script-src 'self'` and no inline scripts (the image build removes the one inline script Angular emits) and a `style-src` nonce, which the edge stamps per request into `index.html`; that file is never cached, while content-hashed assets are cached for a year. The edge sets security headers on the responses it produces itself and adds none to proxied API responses, where Django sets a deny-everything CSP and its own headers. HSTS is sent with `max-age=63072000; includeSubDomains` by both the edge and Django, without `preload`, because preload is hard to reverse and is not needed to secure the first deployment. The edge enforces the same 256 KiB body cap as the backend and answers with the same problem document. The test stack runs this edge with a self-signed certificate generated at start.

## Consequences

- No cross-origin requests or CORS configuration are needed for the app.
- Proxied locations log errors at `emerg` only. Upstream diagnostics use the query-free `edge_upstream` access-log format, so ticket values cannot reach nginx logs; refused or timed-out upstreams appear only as 502/504 responses with upstream timings.
- Policy violations are caught in CI by loading the app through the edge in a headless browser.
- A production deployment must supply its own certificate and trusted-proxy settings.
- Adding any inline script or external origin requires changing the CSP deliberately.
