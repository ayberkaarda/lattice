# Architecture

## Current state

Lattice is a monorepo containing a Django backend, an Angular frontend, service definitions, and API contract tooling. The backend implements accounts (authentication and sessions) and workspaces (members, roles, invitations) behind a REST API under `/api/v1/`, plus health endpoints and background email delivery. The Angular app is still the foundation scaffold and has no screens for these features. Mind-map data, editing, collaboration sessions, and real-time updates are planned and are not current components.

## Components

- **Backend (`backend/`)** — Django configured for ASGI and served by Uvicorn. Settings are layered (`dev`, `prod`, `test`) on a shared base that loads and validates runtime configuration from `LATTICE_*` environment variables (or the root `.env`); query options on the database and Redis URLs are checked against an allowlist. PostgreSQL is the database; Redis is the Celery broker and the store for rate-limit counters. Root URL routes expose `/healthz` (liveness, touches no dependency), `/readyz` (checks PostgreSQL and Redis, returning 503 if either fails), `/api/v1/auth/` (accounts) and `/api/v1/` (workspaces). The container image's `HEALTHCHECK` runs `python -m common.healthcheck`, a standard-library probe.
- **Background workers** — Celery (`backend/config/celery.py`) with Redis as broker. Tasks acknowledge after running and are re-delivered if a worker is lost. They send email (verification, account-exists notice, password reset, invitations) and, from the `beat` scheduler, run hourly cleanup of expired account tokens and sessions and of stale invitations. Tasks are enqueued only after the surrounding transaction commits.
- **Frontend (`frontend/`)** — Angular served locally with its development proxy. The app and its development server are present; application-level behavior is planned.
- **Service stacks** — `compose.yaml` starts PostgreSQL, Redis, and Mailpit by default. The `app` profile (used by the task runner) adds `migrate` (one-shot migrations), `backend`, `worker`, and `beat`. `compose.test.yaml` defines a separate ephemeral test stack (in-memory data) with distinct host ports; the task runner's tests use its PostgreSQL and Redis services.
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

## Development request routing

The Angular development server uses `frontend/proxy.conf.json`:

| Request path | Destination | Behavior |
| --- | --- | --- |
| `/api` and subpaths | `http://127.0.0.1:8000` | Proxied to the backend |
| `/ws` and subpaths | `http://127.0.0.1:8000` | Proxied with WebSocket forwarding enabled |
| `/healthz`, `/readyz` | `http://127.0.0.1:8000` | Proxied to backend health routes |

The WebSocket proxy route is infrastructure only; a real-time collaboration protocol and application behavior are planned. In the Compose network, the backend connects to PostgreSQL and Redis by service name. From the host, local backend settings use loopback addresses and configurable ports. The proxy targets are fixed to port 8000, the default `LATTICE_BACKEND_PORT`.

## Planned components

Mind-map APIs and persistence, collaborative editing, WebSocket event handling, and the frontend experiences for accounts, workspaces, and maps are planned. No implementation or contract endpoints for maps or real-time features exist in the repository today.
