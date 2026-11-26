# Architecture

## Current state

Lattice is a monorepo containing a Django backend, an Angular frontend, service definitions, and API contract tooling. The backend implements accounts (authentication and sessions) and workspaces (members, roles, invitations) behind a REST API under `/api/v1/`, plus health endpoints and background email delivery. The Angular app provides the screens for them (sign-in, registration, email verification, password reset, account settings, workspaces, members, invitations), served in the test stack by an nginx edge. Mind-map data, the map editor, editing, collaboration sessions, and real-time updates are planned and are not current components.

## Components

- **Backend (`backend/`)** — Django configured for ASGI and served by Uvicorn. Settings are layered (`dev`, `prod`, `test`) on a shared base that loads and validates runtime configuration from `LATTICE_*` environment variables (or the root `.env`); query options on the database and Redis URLs are checked against an allowlist. PostgreSQL is the database; Redis is the Celery broker and the store for rate-limit counters. Root URL routes expose `/healthz` (liveness, touches no dependency), `/readyz` (checks PostgreSQL and Redis, returning 503 if either fails), `/api/v1/auth/` (accounts) and `/api/v1/` (workspaces). The container image's `HEALTHCHECK` runs `python -m common.healthcheck`, a standard-library probe.
- **Background workers** — Celery (`backend/config/celery.py`) with Redis as broker. Tasks acknowledge after running and are re-delivered if a worker is lost. They send email (verification, account-exists notice, password reset, invitations) and, from the `beat` scheduler, run hourly cleanup of expired account tokens and sessions and of stale invitations. Tasks are enqueued only after the surrounding transaction commits.
- **Frontend (`frontend/`)** — an Angular single-page app (see Frontend below), served locally by the development server and its proxy, and in the test stack by the edge. Map-related behavior is planned.
- **Edge (`deploy/nginx/`, `frontend/Dockerfile`)** — nginx serves the production build and proxies the backend on one origin (see Edge below).
- **Service stacks** — `compose.yaml` starts PostgreSQL, Redis, and Mailpit by default. The `app` profile (used by the task runner) adds `migrate` (one-shot migrations), `backend`, `worker`, and `beat`. `compose.test.yaml` defines a separate ephemeral test stack (in-memory data) with distinct host ports. It also runs the whole application (`migrate`, `backend`, `worker`, `beat`, `edge`) with production settings behind a self-signed HTTPS edge; the task runner's backend tests use its PostgreSQL and Redis services.
- **Contracts and code generation** — `contracts/openapi.yaml` is the OpenAPI 3.1 contract, generated from the backend with drf-spectacular. `tools/codegen/` generates TypeScript API types from it into `frontend/src/app/core/http/api.types.ts`. CI fails if the committed output differs from a fresh generation.

## Backend structure

- `apps/accounts` — users, authentication sessions, one-time account tokens, login, password flows, profile.
- `apps/workspaces` — workspaces, memberships, invitations, and the role/action matrix.
- `common/` — code shared by apps: Problem Details errors, keyset pagination, the ASGI body-size limit, email sending, typed Celery helpers, health endpoints, logging.
- `config/` — settings, URL routing, ASGI entry point, Celery application.

Each app follows one pattern. Views and serializers handle HTTP only. `selectors.py` holds read queries, scoped to the caller. `services.py` (plus `sessions.py` and `tokens.py` in accounts) holds every write, inside `transaction.atomic()`, and raises domain exceptions (`common/exceptions.py`) that do not depend on DRF or Django HTTP classes. Models stay thin and carry the database constraints.

## Authentication model

- **Credentials.** Email (case-insensitive, unique) and password. Passwords are hashed with Argon2 and must pass Django's validators with a minimum length of 12. Users are deactivated, never deleted.
- **Tokens.** Login returns a short-lived access token (15 minutes, JWT, `Authorization: Bearer`) in the response body and sets a refresh token (14 days) in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie named `__Host-lattice_rt` with `Path=/` and no `Domain`. The `__Host-` prefix stops sibling sites from planting or overwriting it. With `LATTICE_DEV_INSECURE_COOKIE` the development settings use a non-`Secure` cookie named `lattice_rt_dev`; production refuses that option.
- **Sessions.** Every login creates an `AuthSession`, the family of refresh tokens descending from it. Access and refresh tokens carry the session id, and the access-token authenticator checks that the session is live and the user active on every request, so logout, password change, and password reset take effect immediately.
- **Rotation and reuse.** `POST /api/v1/auth/refresh/` rotates the refresh token under a row lock. The immediately previous token stays valid for a 10 second grace window and returns the same successor, which recovers from a lost response. Replaying any other older token is treated as theft: the whole session is revoked. A failed refresh clears the cookie.
- **CSRF.** Refresh and logout are the only cookie-authenticated endpoints. They require an `Origin` header listed in `LATTICE_ALLOWED_ORIGINS` and the custom header `X-Lattice-CSRF: 1`; otherwise they answer 403 `CSRF_FAILED`. All other endpoints use the bearer token, which the browser does not attach on its own.
- **Account tokens.** Email verification (24 hours) and password reset (1 hour) use random single-use tokens. Only their SHA-256 hash is stored, a user has at most one open token per purpose (a new one revokes the previous), and the raw token exists only in the email. A password change or reset revokes the user's sessions.
- **No account enumeration.** Registration and password-reset request answer the same way whether or not the address has an account (an existing account gets a notice email instead). Login runs the password hasher for unknown addresses.
- **Verification gate.** Creating a workspace requires a verified email address (403 `EMAIL_NOT_VERIFIED` otherwise).
- **Lock order.** Account writes lock the user row first, then the user's sessions, then the user's tokens, so concurrent password changes, refreshes, and token issuance wait instead of deadlocking.

## Rate limiting

Throttles are DRF throttle classes whose admission is a single Lua script over a Redis sorted set per key (a sliding window), so parallel requests cannot all pass on the last slot. Rates live in `DEFAULT_THROTTLE_RATES` in `config/settings/base.py`; email-keyed throttles use a hash of the normalised address. Exceeding a limit returns 429 `RATE_LIMITED` with a `Retry-After` header.

| Scope | Rate | Keyed by |
| --- | --- | --- |
| `login_ip`, `login_email` | 10 and 5 per 15 minutes | client address, email |
| `register` | 10 per hour | client address |
| `verify_resend` | 5 per hour | user |
| `password_reset_ip`, `password_reset_email` | 10 and 5 per hour | client address, email |
| `token_confirm` | 30 per hour | client address |
| `password_change` | 10 per hour | user |
| `invitation` (sending) | 30 per hour | user |
| `invitation_accept` | 30 per hour | user |

The client address comes from Uvicorn's proxy-header handling (`--proxy-headers`); DRF itself does not read `X-Forwarded-For`.

## Request body limit

`common/asgi.py` wraps the Django ASGI application and rejects bodies larger than 256 KiB (`DATA_UPLOAD_MAX_MEMORY_SIZE`) with 413 before Django buffers them. A declared `Content-Length` over the cap is refused without reading anything; streamed bodies are counted and cut off at the cap. A malformed `Content-Length` gets 400.

## Errors

Every error response is RFC 9457 Problem Details (`application/problem+json`) with `type` (`urn:lattice:problem:...`), `title`, `status`, `detail`, `reason`, `instance`, and, for validation failures, `errors`. `reason` is a stable machine-readable code (for example `INVALID_PAYLOAD`, `LAST_OWNER`, `ALREADY_MEMBER`, `RATE_LIMITED`, `CSRF_FAILED`). Services raise domain exceptions; one DRF exception handler maps them and framework errors to this shape.

## Pagination

List endpoints use keyset pagination: `?cursor=` (opaque), `?page_size=` (default 50, at most 500), and an allowlisted `?ordering=` per endpoint. The cursor encodes the last row's `(ordering value, id)` pair and the next page is selected with a lexicographic comparison, with `id` as tiebreaker, so every row is visited exactly once even when many rows share a value. Responses are `{next, previous, results}`. Unsupported ordering fields and malformed cursors are rejected with `INVALID_PAYLOAD`.

## Workspaces

- **Roles.** `owner`, `editor`, `viewer`. There is no owner column: ownership is the set of memberships with role `owner`.
- **Privacy.** A workspace is addressed by its immutable slug. Non-members get 404, the same as for a workspace that does not exist; members whose role does not allow an action get 403 `FORBIDDEN`.
- **Role/action matrix** (`apps/workspaces/permissions.py`). Maps and other content are planned, so only workspace-management actions exist today.

| Action | Owner | Editor | Viewer |
| --- | :---: | :---: | :---: |
| Read workspace, members, invitations | yes | yes | yes |
| Rename workspace | yes | no | no |
| Delete workspace | yes | no | no |
| Manage members (invite, revoke invitation, change a role, remove another member) | yes | no | no |
| Leave workspace (remove self) | yes | yes | yes |

- **Invitation flow.** An owner invites an email address as `editor` or `viewer` (`POST /api/v1/workspaces/{slug}/invitations/`). The request does the same work whether or not the address has an account. A newer invitation for the same address replaces the open one. The email task creates the token (so a raw token never passes through the broker), stores only its hash, and mails a link built from `LATTICE_FRONTEND_URL`; invitations expire after 7 days. The invitee, logged in, posts the token to `POST /api/v1/invitations/accept/`. Acceptance locks the workspace and the invitation, and requires that the invitation is pending, unexpired, addressed to the caller's email, and issued by someone who is still an active owner; then it creates the membership and marks the invitation used in one transaction. These failures all look the same (`INVALID_TOKEN`). An existing member is never upgraded (`ALREADY_MEMBER`), and a retry by the user who accepted returns the existing membership. Owners are appointed afterwards by changing a member's role.
- **Last-owner rule.** A workspace always keeps at least one owner. The service layer enforces it under a lock on the workspace row (`LAST_OWNER`, 409) for role changes, removals, and leaving. A deferred constraint trigger in PostgreSQL is the backstop: it rejects any commit that would leave an existing workspace without an owner, and it takes the workspace row lock itself so that two sessions demoting different owners concurrently cannot both commit. Deleting the workspace is allowed. A second trigger makes the slug immutable.
- **Lock order.** Every membership change locks the workspace row first, then the invitation, then membership rows, and re-checks the actor's role under that lock, so a demotion committed a moment earlier is honoured.

## API endpoints

All paths are under `/api/v1/`; the authoritative description is `contracts/openapi.yaml`.

| Method and path | Purpose |
| --- | --- |
| `POST auth/register/` | Create an account (202, same answer for existing addresses) |
| `POST auth/verify-email/` | Confirm an email address |
| `POST auth/verify-email/resend/` | Send a new verification email |
| `POST auth/login/` | Start a session |
| `POST auth/refresh/` | Rotate the refresh cookie, return an access token |
| `POST auth/logout/` | End the session and clear the cookie |
| `GET`, `PATCH auth/me/` | Read or update the profile |
| `POST auth/password-reset/request/`, `POST auth/password-reset/confirm/` | Reset a forgotten password |
| `POST auth/password/change/` | Change the password |
| `GET`, `POST workspaces/` | List own workspaces, create one |
| `GET`, `PATCH`, `DELETE workspaces/{slug}/` | Read, rename, delete |
| `GET workspaces/{slug}/members/` | List members |
| `PATCH`, `DELETE workspaces/{slug}/members/{user_id}/` | Change a role, remove a member or leave |
| `GET`, `POST workspaces/{slug}/invitations/` | List, send invitations |
| `DELETE workspaces/{slug}/invitations/{invitation_id}/` | Revoke an invitation |
| `POST invitations/accept/` | Accept an invitation |

## Frontend

Source lives in `frontend/src/app`:

- `core/config` loads `config.json` (`API_URL`, `WS_URL`) at start, so one build runs behind any proxy.
- `core/http` is the API layer: typed clients per resource, the generated `api.types.ts`, an interceptor that attaches the bearer token to requests for the API origin only, an interceptor that maps every failure to a typed `ApiError` (Problem Details with `reason`) and retries safe requests on retryable errors, and runtime response guards.
- `core/auth` is the session layer (below).
- `shared/ui` is the UI kit, `shared/theme` the theme service, `shell` the header and menus.
- `features/auth` and `features/workspaces` hold the screens. Server state, loading, error, and paging state live in signal stores (`@ngrx/signals`); components read signals. `features/workspaces/roles.ts` mirrors the server's role/action matrix to hide or disable actions; the server stays the authority.
- Every page is lazy-loaded. User-visible strings use `$localize` with explicit ids; the source locale is `en`.

### Session in the browser

- The access token lives only in memory (a signal store) and is never written to storage. The refresh cookie is `HttpOnly` and invisible to the app. On start the app restores the session with a silent refresh, and the navigation guards wait for it to finish.
- A 401 triggers one shared refresh (single flight) and one retry. Across tabs, the refresh runs under a Web Lock (`lattice-auth-refresh`), and tabs exchange new tokens, sign-in, sign-out, and profile changes over a `BroadcastChannel` (`lattice-auth`), in memory only. Where Web Locks are missing, the server-side row lock on session rotation still serialises refreshes.
- Session boundaries: each request is bound to the session generation it was sent in. If the session ends or switches account before the request settles, its result (success or error) is replaced by a `SESSION_CHANGED` error and is neither retried nor applied, so work started for one account cannot show up under another.
- Response validation: every JSON body is checked by a runtime guard that lists each property of its generated type, so a malformed response becomes an `ApiError` instead of a crash.
- Secrets in URL fragments: email links carry one-time tokens in the fragment (`#token=...`), which browsers send neither to servers nor in `Referer`. A page reads the token, keeps it in memory, and removes the fragment from the address bar and history. If a signed-out visitor is redirected to sign-in, the guard keeps the fragment in an in-memory holder (lost on reload) and puts only a token-free `returnUrl` in the query; after signing in in the same tab, the page claims it once. `returnUrl` must be an in-app path.

### Routes

Guards are applied per group as `canMatch`, so a page the user may not open never loads its code.

| Path | Guard | Page |
| --- | --- | --- |
| `/` | none | redirects to `/workspaces` when signed in, else `/auth/login` |
| `/login`, `/verify-email` | none | redirect to the `/auth/...` page, keeping query and fragment |
| `/auth/login`, `/auth/register`, `/auth/check-email`, `/auth/forgot-password` | guests only | sign-in, registration, inbox notice, password reset request |
| `/auth/verify-email`, `/auth/reset-password` | none | email links (token in the fragment) |
| `/account` | signed in | account settings |
| `/invitations/accept` | signed in | accept an invitation (token in the fragment) |
| `/workspaces`, `/workspaces/new` | signed in, verified email | list, create |
| `/workspaces/:slug`, `.../members`, `.../invitations`, `.../settings` | signed in, verified email | overview, members, invitations, settings |
| anything else | none | not-found page |

Unverified users are sent to `/verify-email`; signed-out visitors to `/login` with a `returnUrl`.

### UI kit and theming

`shared/ui` is an in-house kit. Behavior (menus, dialogs, overlays, focus) comes from `@angular/aria` and `@angular/cdk` primitives; the components are Lattice's own: button, form field and input, dialog and confirm dialog, menu, toast, tooltip, avatar, and icon. Styling comes from design tokens in `frontend/src/styles/tokens.css` (surfaces, text, borders, accent, status colors, a categorical palette, typography), defined with `light-dark()` so one set serves both schemes. `ThemeService` stores the choice (`system`, `light`, or `dark`) in `localStorage` under `lattice.theme` and sets `data-theme` on the root element; `system` follows the operating system.

## Edge

In the test stack, and in the `edge` target of `frontend/Dockerfile`, nginx runs unprivileged on ports 8080 and 8443. Configuration is in `deploy/nginx`.

- **Routing.** On 8443 (TLS 1.2 and 1.3, HTTP/2): `/api` and `/api/`, `/healthz`, and `/readyz` proxy to the backend; `/ws/` proxies with upgrade support and a one-hour idle timeout; everything else is the Angular build, with a fallback to `index.html` for client routes. Port 8080 answers `/edge-healthz` and redirects everything else to HTTPS. The edge overwrites `X-Forwarded-For`, `X-Forwarded-Proto`, and `X-Request-ID`; the test stack lets Uvicorn trust them from any address (`FORWARDED_ALLOW_IPS`) because the edge address is not fixed.
- **Content-Security-Policy** on the HTML document: `default-src 'self'`, `script-src 'self'` (no inline scripts, no `eval`; the image build removes the one inline script Angular emits), `style-src 'self'` plus a nonce, `img-src 'self' data: blob:`, `font-src 'self'`, `connect-src 'self'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'none'`, and `upgrade-insecure-requests`. Angular adds styles at runtime, so the edge stamps a per-request nonce (nginx's request id) into `<app-root ngCspNonce>` and the `<style>` tags of `index.html`, which is therefore never cached.
- **Headers on edge responses.** `Strict-Transport-Security: max-age=63072000; includeSubDomains` (no `preload`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, and a restrictive `Permissions-Policy`.
- **Caching.** Content-hashed assets: one year, `immutable`. `config.json`: `no-cache`. `index.html`: `no-store`. Other files and client routes: `no-cache`.
- **Body limit.** `client_max_body_size 256k`, the same cap as the backend; an oversized body gets the same 413 problem document with reason `LIMIT_EXCEEDED`.
- **Logs.** Access logs record the path without the query string and omit authorization headers and cookies.
- **Who owns which headers.** The edge adds no headers to proxied `/api`, `/healthz`, and `/readyz` responses. Django sets its own on everything it serves (`backend/common/security.py` and settings): a CSP that denies everything (`default-src 'none'`), `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: no-store, private` on `/api/` responses that set no caching of their own, and, with production settings, HSTS (same value, no preload) and an HTTPS redirect that exempts the health routes. The ASGI body-limit response carries the same baseline headers.

## Test layers

| Layer | Command | What it covers |
| --- | --- | --- |
| Backend | `uv run tasks.py test` (needs the test services) | services, views, constraints, throttling, headers; 90% coverage gate |
| Frontend unit | `uv run tasks.py test` | Vitest with jsdom: stores, guards, session, UI kit, pages |
| Browser, stub backend | `uv run tasks.py e2e` | headless Chromium against the development server and a stub backend |
| Edge | `uv run tasks.py edge` | headers, CSP, routing, body limit, an account flow, no CSP violations in the app |
| Full stack | `uv run tasks.py e2e-fullstack` | account and workspace flows through the edge with real email from Mailpit, plus axe accessibility checks in light and dark |

## Development request routing

The Angular development server uses `frontend/proxy.conf.json`:

| Request path | Destination | Behavior |
| --- | --- | --- |
| `/api` and subpaths | `http://127.0.0.1:8000` | Proxied to the backend |
| `/ws` and subpaths | `http://127.0.0.1:8000` | Proxied with WebSocket forwarding enabled |
| `/healthz`, `/readyz` | `http://127.0.0.1:8000` | Proxied to backend health routes |

The WebSocket proxy route is infrastructure only; a real-time collaboration protocol and application behavior are planned. In the Compose network, the backend connects to PostgreSQL and Redis by service name. From the host, local backend settings use loopback addresses and configurable ports. The proxy targets are fixed to port 8000, the default `LATTICE_BACKEND_PORT`.

## Planned components

Mind-map APIs and persistence, the map editor, collaborative editing, WebSocket event handling, and the frontend experiences for maps are planned. No implementation or contract endpoints for maps or real-time features exist in the repository today; `/ws` is proxied but nothing serves it.
