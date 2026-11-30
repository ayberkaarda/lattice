<div align="center">

# Lattice

**Real-time collaborative mind maps built on a server-authoritative, append-only operation log: Django and Channels behind, an Angular SVG editor in front, with performance budgets and a security checklist that the tests enforce.**

English | [Türkçe](README.tr.md)

[![ci](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml/badge.svg)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![backend-lint](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=backend-lint&label=backend-lint)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![backend-test](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=backend-test&label=backend-test)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![frontend-lint](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=frontend-lint&label=frontend-lint)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![frontend-test](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=frontend-test&label=frontend-test)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![contracts-diff](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=contracts-diff&label=contracts-diff)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![e2e](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=e2e&label=e2e)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![edge](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=edge&label=edge)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![e2e-fullstack](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=e2e-fullstack&label=e2e-fullstack)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![bench](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=bench&label=bench)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![prod-smoke](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=prod-smoke&label=prod-smoke)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![audit](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=audit&label=audit)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![images](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=images&label=images)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<img src="docs/images/presence-light.png" alt="Lattice map editor with a second user on the same map: their avatar chip, their live cursor with a name chip and an outline on the node they selected" width="900">

</div>

**Worth a look:**

- **Collaboration on an operation log.** Every edit is an operation that names the row version it was based on. The server applies it under the map lock or rejects it with the current state, appends it to a per-map log and broadcasts it in commit order; clients keep their unconfirmed changes and replay them on top of the canonical state (rebase on reject). See [ADR 0011](docs/adr/0011-server-authoritative-concurrency.md) and [docs/architecture.md](docs/architecture.md).
- **Revocation reaches open sockets.** Removing a member, changing a role, signing out, changing a password or archiving a map closes or downgrades the affected WebSockets, and authorization is re-read before inbound and outbound frames ([ADR 0015](docs/adr/0015-realtime-tickets-and-revocation.md)).
- **One rate limit for REST and WebSocket.** Operation submissions, undo and redo draw from one atomic Redis token bucket per user, whichever transport they use ([ADR 0016](docs/adr/0016-shared-token-bucket.md)).
- **Property-based tests.** Schemathesis generates requests from `contracts/openapi.yaml` and checks every answer against the same document; Hypothesis state machines apply long random operation sequences (500+ in one run) and check that folding the stored inverses restores the original content.
- **Budgets that are measured, not assumed.** Snapshot, submit-to-ack and broadcast latency, layout time and bundle size have budgets that CI enforces ([docs/performance.md](docs/performance.md)).
- **A security checklist backed by tests.** Every item of [docs/security-checklist.md](docs/security-checklist.md) names the tests or CI steps that prove it, including a production-stack backup and restore round trip in CI; the few places where the code departs from the original specification are recorded in [ADR 0018](docs/adr/0018-release-decisions-and-accepted-deviations.md).

## Features

- **Real-time collaboration.** Everyone on a map edits it at once over an authenticated WebSocket. Collaborators appear as avatar chips, live cursors with name chips, and outlines on the nodes they select or edit.
- **Server-authoritative operation log.** Map content changes only through an append-only, per-map operation log (create, edit, move, delete, links, settings) with optimistic concurrency per field, idempotent submission, commit-ordered broadcasts, catch-up after a gap, and snapshot loading.
- **Undo and redo from the log.** Each member undoes and redoes their own latest changes; an undo appends the inverse operation instead of rewriting history.
- **SVG map editor.** Tree and radial layouts, inline editing, keyboard shortcuts for every action, drag and drop to move branches, cross-links with labels, and culling plus level of detail for large maps.
- **Command palette and outline.** Ctrl/Cmd+K finds a node and centres it, opening folded branches on the way. An accessible outline tree mirrors the map for keyboard and screen-reader users.
- **History.** The change log, newest first, grouped by person and minute; picking an entry highlights the nodes it touched.
- **Export.** PNG drawn entirely in the browser from the current view, Markdown and JSON from one consistent server snapshot.
- **Workspaces and roles.** Owners, editors and viewers, email invitations whose one-time token stays in the URL fragment, and a private collapsed state per member and node. Maps can be created, renamed, archived, duplicated, and searched.
- **Accounts.** Email and password with verification and password reset, Argon2 hashing, an in-memory access token and a rotating `__Host-` refresh cookie.
- **Accessible light and dark themes** that follow the system or a pinned choice, a layout that works from phone to desktop, and axe checks of the pages and the editor in both themes.
- **Measured performance budgets.** Snapshot, submit-to-ack and broadcast latency, layout time for 5 000 nodes and the initial bundle size are measured and enforced in CI. See [docs/performance.md](docs/performance.md).

## Architecture

```mermaid
flowchart LR
    Browser["Browser<br/>Angular SPA"] -->|"HTTPS: app, /api, /ws"| Edge["edge<br/>nginx: TLS, CSP"]
    Edge -->|"/api, /healthz, /readyz"| Backend["backend<br/>Django + Channels<br/>on Uvicorn (ASGI)"]
    Edge -->|"WebSocket /ws/maps/..."| Backend
    Backend --> PG[("PostgreSQL 19")]
    Backend <-->|"channel layer, presence,<br/>tickets, rate limits"| Redis[("Redis 8")]
    Backend -->|"tasks, after commit"| Redis
    Beat["beat<br/>Celery scheduler"] -->|"hourly cleanup"| Redis
    Redis -->|"tasks"| Worker["worker<br/>Celery"]
    Worker --> PG
    Worker -->|"SMTP"| Mail["Mail server<br/>(Mailpit locally)"]
```

1. The browser signs in over REST. The access token lives only in memory; the refresh token is an `HttpOnly` `__Host-lattice_rt` cookie that rotates on every use.
2. The editor loads the map from one consistent snapshot, asks for a 30-second, single-use ticket, and opens the map WebSocket. The server checks the `Origin`, consumes the ticket, and re-reads membership, role, session and archive state in PostgreSQL.
3. Each edit is sent as an operation with a client id, a sequence number and the row version it was based on. The server applies it under the map lock, checks the role and the limits, appends it to the log and advances the map version.
4. After the transaction commits, the canonical operation is broadcast to every member's socket in commit order. Clients replay their pending changes on top; a gap in the sequence triggers a catch-up through `GET maps/{map_id}/operations/?since=`.
5. Presence (cursor, selection, editing) is kept per connection in Redis with a 30-second expiry and relayed to the other sockets.
6. Email (verification, password reset, invitations) is queued for the Celery worker after the surrounding transaction commits, and the beat scheduler cleans up expired tokens, sessions and invitations every hour.

In development the Angular development server takes the edge's place and proxies `/api`, `/ws`, `/healthz` and `/readyz` to the backend. Components, the data model, lock order, the realtime protocol and the editor internals are described in [docs/architecture.md](docs/architecture.md); the decisions behind them are in [docs/adr/](docs/adr/). The REST API is described by `contracts/openapi.yaml` and the operation protocol by `contracts/ws-protocol.md`, with JSON Schemas in `contracts/shared-types/`.

### API at a glance

All paths are under `/api/v1/` and need a bearer access token (see `docs/architecture.md` for the full list, including accounts and workspaces).

| Endpoint | Purpose |
| --- | --- |
| `GET`, `POST workspaces/{slug}/maps/` | List a workspace's maps (`search`, `archived`, `ordering`), create a map |
| `GET`, `PATCH maps/{map_id}/` | Read a map, rename it |
| `POST maps/{map_id}/archive/`, `POST maps/{map_id}/unarchive/` | Archive and restore a map (owners) |
| `POST maps/{map_id}/duplicate/` | Copy the live content into a new map |
| `GET maps/{map_id}/snapshot/` | Load version, settings, live nodes and links from one consistent state |
| `POST maps/{map_id}/operations/` | Submit one operation |
| `GET maps/{map_id}/operations/?since=` or `?before=` | Catch up after a gap, or page through history |
| `POST maps/{map_id}/undo/`, `POST maps/{map_id}/redo/` | Undo or redo the caller's latest operation |
| `GET maps/{map_id}/export/?kind=markdown` or `?kind=json` | Download the map |
| `GET maps/{map_id}/view-state/`, `PUT`, `DELETE maps/{map_id}/view-state/nodes/{node_id}/` | The caller's private collapsed nodes |
| `POST realtime/tickets/` | Issue a short-lived ticket for a member's map WebSocket |

The WebSocket endpoint is `/ws/maps/{map_id}/?ticket=...`; it carries operation submissions, acknowledgements, broadcasts, presence, and authorization renewal. See `contracts/ws-protocol.md` for its message contract.

## Screenshots

Everything below was captured with headless Chromium from the local development stack, with the demo data of `uv run tasks.py seed`. A few edits by two demo accounts and two extra workspaces were then added through the REST API, so that history, presence and the workspace list have something to show.

### Sign in

| Light | Dark |
|---|---|
| ![Sign in, light](docs/images/sign-in-light.png) | ![Sign in, dark](docs/images/sign-in-dark.png) |

### Workspaces

| Light | Dark |
|---|---|
| ![Workspaces, light](docs/images/workspaces-light.png) | ![Workspaces, dark](docs/images/workspaces-dark.png) |

### Workspace overview and map list

| Light | Dark |
|---|---|
| ![Workspace overview with its maps, light](docs/images/map-list-light.png) | ![Workspace overview with its maps, dark](docs/images/map-list-dark.png) |

### Editor, radial layout

| Light | Dark |
|---|---|
| ![Editor in the radial layout, light](docs/images/editor-radial-light.png) | ![Editor in the radial layout, dark](docs/images/editor-radial-dark.png) |

### Editor, tree layout

| Light | Dark |
|---|---|
| ![Editor in the tree layout, light](docs/images/editor-tree-light.png) | ![Editor in the tree layout, dark](docs/images/editor-tree-dark.png) |

### Live presence

A second account has the same map open in its own browser: its avatar chip, its cursor with a name chip, and an outline on the node it selected.

| Light | Dark |
|---|---|
| ![Presence of a second user, light](docs/images/presence-light.png) | ![Presence of a second user, dark](docs/images/presence-dark.png) |

### Outline

The outline is an accessible tree of every visible node. It stays out of sight until keyboard focus enters it.

| Light | Dark |
|---|---|
| ![Map outline, light](docs/images/outline-light.png) | ![Map outline, dark](docs/images/outline-dark.png) |

### Command palette

| Light | Dark |
|---|---|
| ![Command palette searching nodes, light](docs/images/command-palette-light.png) | ![Command palette searching nodes, dark](docs/images/command-palette-dark.png) |

### History

| Light | Dark |
|---|---|
| ![History panel, light](docs/images/history-light.png) | ![History panel, dark](docs/images/history-dark.png) |

### Export

| Light | Dark |
|---|---|
| ![Export dialog, light](docs/images/export-light.png) | ![Export dialog, dark](docs/images/export-dark.png) |

### Mobile

| Map list, light | Map list, dark | Editor, light | Editor, dark |
|---|---|---|---|
| <img src="docs/images/mobile-map-list-light.png" alt="Mobile map list, light" width="200"> | <img src="docs/images/mobile-map-list-dark.png" alt="Mobile map list, dark" width="200"> | <img src="docs/images/mobile-editor-light.png" alt="Mobile editor, light" width="200"> | <img src="docs/images/mobile-editor-dark.png" alt="Mobile editor, dark" width="200"> |

## Tech stack

| Component | Path | Stack |
|---|---|---|
| backend | [`backend`](backend) | Python 3.14.10, Django 6.1.3, Django REST framework 3.18.3, Channels 4.3.2 with channels-redis, Uvicorn 0.54.0, Celery 5.7.0, Simple JWT 5.5.1, drf-spectacular 0.30.0, psycopg 3.3.9, Pydantic 2.14 and pydantic-settings, structlog, uv |
| frontend | [`frontend`](frontend) | Angular 22.3.0 (standalone components, signals), `@angular/cdk` and `@angular/aria`, `@ngrx/signals` 22.0.1, RxJS 7.8.2, TypeScript 6.0.3, Vitest 5.1.2, Playwright 1.65.1, `@axe-core/playwright` 4.14.1 |
| edge | [`deploy/nginx`](deploy/nginx), [`frontend/Dockerfile`](frontend/Dockerfile) | nginx 1.30.8 serving the production build, TLS, a CSP with a per-request nonce |
| codegen | [`tools/codegen`](tools/codegen) | TypeScript 5.9.3, openapi-typescript 7.13.0 |
| contracts | [`contracts`](contracts) | OpenAPI 3.1 generated from the backend, the WebSocket protocol, JSON Schemas of operations and map state |
| services | [`compose.yaml`](compose.yaml), [`compose.test.yaml`](compose.test.yaml) | Docker Compose, PostgreSQL 19.0, Redis 8.12.0, Mailpit 1.34.0 |
| tooling | [`tasks.py`](tasks.py) | Task runner run with `uv` (standard library only), Ruff 0.17.6, mypy 2.4.1 (strict), pytest 9.2.0, Hypothesis, Schemathesis 4.34.2, ESLint 10, Prettier 3.10 |
| CI | [`.github/workflows`](.github/workflows) | GitHub Actions: one `ci` workflow with twelve jobs, actions pinned by commit SHA, a nightly dependency audit |

## Quick start

Lattice runs locally with Docker Compose for the services and the Angular development server for the app. Running it in production with `compose.prod.yaml`, backups, restore and rollback are described in [docs/operations.md](docs/operations.md). The production and test stacks give the edge a fixed address on a dedicated Docker network (`172.31.240.0/29` by default); if that subnet clashes with one on your host, set `LATTICE_EDGE_SUBNET`, `LATTICE_EDGE_IP_RANGE` and `LATTICE_EDGE_ADDRESS`.

**Requirements:**

- Python **3.14.10** and `uv`.
- Node.js **26.13.1**, which ships npm **11.20.0**.
- Docker with the Docker Compose plugin, for the development services and backend container.

The task runner can use Node/npm from `PATH`, or from the directory named by `LATTICE_NODE_DIR`.

**One command with demo data:**

```sh
uv run tasks.py demo
```

It builds and starts the development stack, seeds the demo accounts, workspace and maps inside the backend container (no `.env` needed), prints the app URL and the demo logins, and then serves the app at http://localhost:4200 until you press Ctrl+C. The stack keeps running afterwards; stop it with `uv run tasks.py down`. `--no-serve` stops after seeding. The demo password is published, so this is for local use only.

The same, step by step:

**1. Create `.env`.** Copy `.env.example` to `.env` at the repository root, then adjust the values for your machine if needed.

```sh
cp .env.example .env              # Windows PowerShell: Copy-Item .env.example .env
```

**2. Start the development stack:** PostgreSQL, Redis, Mailpit, and the application services built from `backend/Dockerfile`. These are `migrate` (applies migrations once and exits), `backend` (the API), `worker` (Celery worker that sends email), and `beat` (Celery scheduler for hourly cleanup of expired tokens, sessions, and invitations). The backend, worker, and beat wait for `migrate` to finish.

```sh
uv run tasks.py up
# without the task runner:
docker compose -f compose.yaml --profile app up --detach --wait --build
```

**3. Start the Angular development server** in another terminal. Install the dependencies once first:

```sh
cd frontend
npm ci
npm run start
```

**4. Open the app** at http://localhost:4200. The development server proxies `/api` to the backend on port 8000, so the app and the API share one origin; register an account, then read the verification email in Mailpit (http://localhost:8025) and follow its link. The refresh cookie is `__Host-` prefixed and `Secure`, which browsers accept on `localhost`; only for another plain-`http://` host set `LATTICE_DEV_INSECURE_COOKIE=true`.

**5. Optional: load the demo data** (three demo accounts, the `demo` workspace and its maps; see [Demo data](#demo-data-local-use-only)).

```sh
uv run tasks.py seed
# without the task runner (manage.py defaults to the development settings and reads .env):
cd backend
uv run python manage.py seed_demo
```

**6. Stop it.**

```sh
uv run tasks.py down
# or: docker compose -f compose.yaml --profile app down --remove-orphans     (add --volumes to delete the data volumes)
```

Run a task through the repository task runner with `uv run tasks.py <target>`. Available targets are `up`, `down`, `migrate`, `lint`, `typecheck`, `test`, `e2e`, `edge`, `e2e-fullstack`, `seed`, `demo`, `bench`, `openapi`, and, for the production stack, `backup`, `restore` and `prod-smoke`; `uv run tasks.py --help` and `uv run tasks.py <target> --help` describe them. Use `uv run tasks.py up --deps-only` to start only PostgreSQL, Redis, and Mailpit. `uv run tasks.py migrate` applies migrations to the development database from your host (it needs the database running and `.env` pointing at it). Stop the stack with `uv run tasks.py down`; add `--volumes` to also delete the data volumes.

### Windows notes

- There is no Makefile: `tasks.py` is the single entry point and runs the same way in PowerShell, Git Bash, and on Linux and macOS. It resolves `npm.cmd` through `PATH` itself.
- If Node.js is installed through a version manager and not on `PATH`, point `LATTICE_NODE_DIR` at the directory that holds `node` and `npm` (in `.env`, or for one shell with `$env:LATTICE_NODE_DIR = "..."` in PowerShell).
- A local PostgreSQL often holds port 5432. Set `LATTICE_DB_PORT` (and the port in `LATTICE_DATABASE_URL`) in `.env`, as described under [Ports](#ports).
- Benchmarks on a Windows host run slower than on Linux: the database and Redis sit behind Docker Desktop's port forwarding and asyncio timers are coarse, see [docs/performance.md](docs/performance.md).

## Testing and quality gates

| Layer | Command (from the repository root) | Notes |
|---|---|---|
| lint | `uv run tasks.py lint` | Backend Ruff lint and format check, frontend ESLint and Prettier check |
| types | `uv run tasks.py typecheck` | Backend mypy (strict), frontend and codegen type-checks |
| unit and integration | `uv run tasks.py test` | Backend pytest with a 90% coverage gate (Hypothesis state machines, Schemathesis against `contracts/openapi.yaml`, the security checks in `backend/tests/security/`), frontend Vitest in jsdom and in headless Chromium, codegen tests; needs the test services |
| browser, stub backend | `uv run tasks.py e2e` | Headless Chromium against the Angular development server and a stub backend; no Docker needed |
| edge | `uv run tasks.py edge` | Routing, headers, CSP, body limit and an account flow through the nginx edge, then a CSP-violation check in headless Chromium |
| full stack | `uv run tasks.py e2e-fullstack [filters]` | Playwright through the HTTPS edge with real email from Mailpit: accounts, workspaces, two-user collaboration, keyboard use, drag and links, palette, export, frame time, axe checks in light and dark |
| budgets | `uv run tasks.py bench` | Layout benchmark, initial bundle check and the server benchmark; each fails when its budget is missed, see [docs/performance.md](docs/performance.md) |
| contracts | `uv run tasks.py openapi` | Regenerates the OpenAPI schema, the shared JSON Schemas and the generated TypeScript; CI fails on drift |

In `frontend/`, `npm run test:browser` runs the Vitest browser-mode suite in headless Chromium (canvas text measurement, PNG export; `uv run tasks.py test` runs it too), and `npm run bench` runs the layout benchmarks. `uv run tasks.py e2e` covers `frontend/e2e` excluding the full-stack folder; it needs no Docker services, but the browser must be installed once with `npx playwright install chromium` in `frontend/`. `uv run tasks.py openapi` validates and regenerates the OpenAPI schema, the shared-type JSON Schemas in `contracts/shared-types/`, and the generated TypeScript API types and message validators; it needs no running services.

The test target does not start services. It expects the PostgreSQL and Redis services from `compose.test.yaml` to be running, for example:

```sh
docker compose -f compose.test.yaml up --detach --wait db redis
docker compose -f compose.test.yaml down --remove-orphans
```

The first command starts them and the second stops them. The test stack has its own project name, ports, and credentials, and its data is held in memory and discarded when it stops.

### Test stack over HTTPS

`compose.test.yaml` also contains the full application: `migrate`, `backend`, `worker`, `beat`, and an `edge` container (nginx serving the production Angular build and proxying `/api`, `/ws`, `/healthz`, and `/readyz` to the backend). The backend runs with the production settings behind the edge, so the stack is served over HTTPS at `https://localhost:58443` with a self-signed certificate generated in memory when the edge starts; browsers will warn about it, and the checks below ignore the warning. Two targets drive it, build the images, and remove the stack afterwards unless `--keep` is given:

- `uv run tasks.py edge` checks routing, headers, the Content-Security-Policy, the request body limit, and an account flow through the edge (`deploy/nginx/check_edge.py`), then loads the app in headless Chromium and fails on any CSP violation (`deploy/nginx/check-csp.mjs`), and finally checks that query strings never reach the edge logs (`deploy/nginx/check_edge_logs.py`).
- `uv run tasks.py e2e-fullstack [filters]` runs the full-stack Playwright tests in `frontend/e2e/fullstack` against the same stack, reading emails from Mailpit. Optional arguments are Playwright test filters.

Both need Docker and, in `frontend/`, the browser installed once with `npx playwright install chromium`.

### Performance budgets

`uv run tasks.py bench` runs every budget (`--frontend-only` or `--server-only` select one part; arguments after `--` go to the server benchmark). Run the operation and realtime benchmark alone from `backend/` with `uv run python scripts/bench_operations.py --json bench.json`. By default it starts temporary PostgreSQL and Redis containers, migrates a local database, measures snapshot requests and WebSocket submit/ack/broadcast latency, then removes the containers. In one development-machine run (Phase 4, Windows host with Docker Desktop, not CI), p95 was 30.17 ms for snapshot round trips, 18.55 ms for server-side WebSocket submit-to-ack, and 19.77 ms for delivery to a second client; operation pacing achieved 13.02/s against a requested 15/s. These are local measurements and depend on the development environment. Use `--help` for workload options or `--base-url` to measure an existing server.

| Budget | Limit | Enforced in CI |
|---|---|---|
| `GET maps/{map_id}/snapshot/`, 2 000 nodes | p95 < 150 ms | `bench` job |
| WebSocket submit to ack, server-side | p95 < 80 ms | `bench` job |
| Broadcast to a second client | p95 < 200 ms | `bench` job |
| Layout of 5 000 nodes | p95 < 50 ms | `frontend-test` job |
| Initial JavaScript, gzipped | < 350 kB (121.06 kB in the latest local build) | `frontend-test` job |

The method, the latest numbers, and how frame time during pan and zoom is measured are in [docs/performance.md](docs/performance.md).

### CI

The backend test configuration enforces a 90% coverage threshold. Frontend checks include linting, formatting, type-checking, tests, and a production build in CI. CI also checks migrations, Django deployment settings, generated contract diffs, dependency audits, and container configuration/builds.

Pull requests and pushes to `main` run one workflow, `ci`, whose jobs are: `backend-lint` (Ruff, mypy), `backend-test` (migrations on an empty database, pytest with the coverage gate, `makemigrations --check`, `check --deploy` under the production settings), `frontend-lint`, `frontend-test` (unit and browser-mode tests, the layout benchmark, a production build and the bundle budget), `contracts-diff` (generation checks), `e2e` (end-to-end tests against a stub backend), `edge` (the edge checks), `e2e-fullstack` (full-stack browser tests through the edge), `bench` (the server budgets measured through the edge of the test stack), `prod-smoke` (the production stack built and checked with throwaway values, then a backup, destroy and restore round trip; see [docs/operations.md](docs/operations.md)), `audit` (dependency audits), and `images` (Compose validation, backend image and production edge image). The nightly scheduled run executes only the dependency audits. Pull requests should have green CI before merge.

## Security highlights

- **Sessions:** a 15-minute access token kept only in memory; a 14-day refresh token in an `HttpOnly`, `Secure`, `SameSite=Strict` `__Host-lattice_rt` cookie that rotates under a row lock, with a 10-second grace window, and revokes the whole session when an older token is replayed. Logout, password change and reset take effect at once.
- **CSRF:** refresh and logout, the only cookie-authenticated endpoints, need an allowlisted `Origin` and the `X-Lattice-CSRF` header; everything else uses the bearer token.
- **Passwords and account tokens:** Argon2, Django's validators on every path that sets a password, single-use verification and reset tokens stored only as SHA-256 hashes, and identical answers for known and unknown addresses on register, reset and invitation.
- **Invitations:** hashed, expiring, single use, bound to workspace, email and role, and carried in the URL fragment so they never reach a server log.
- **WebSocket:** 30-second single-use tickets bound to user, session and map, an exact `Origin` allowlist, authorization re-read on renewal and before frames are sent, revocation that closes sockets when access changes, and tickets redacted from logs.
- **Authorization and input:** a tested role/action matrix with object-level checks and tenant-filtered lists, allowlisted writable fields, styles and ordering, limits enforced the same way on REST and WebSocket, and a 256 KiB request body cap.
- **Rate limits:** on login, registration, verification, password reset, invitations, duplication, export, tickets, operations and presence; they fail closed when Redis is down.
- **Browser:** same origin everywhere and no CORS; the edge sends a strict Content-Security-Policy with a per-request style nonce and no inline script, plus HSTS, `nosniff` and `Referrer-Policy: no-referrer`; Django sends `default-src 'none'` on API responses.
- **Supply chain:** exact version pins, locked installs, `pip-audit` and `npm audit` on every pull request and nightly, actions pinned by commit SHA with a read-only token.

The status of every item of the security checklist, with the tests that prove it, is in [docs/security-checklist.md](docs/security-checklist.md): all 23 items are verified; for item 23 the rollback procedure across releases is reviewed rather than tested (see [Known limitations](#known-limitations)). Item 17 (raw SQL) is verified on the strength of [ADR 0018](docs/adr/0018-release-decisions-and-accepted-deviations.md), which accepts a short, test-pinned list of row-lock, timeout and probe statements beyond the specification's wording.

## Project status

| Phase | Scope | Status |
|---|---|---|
| P0 | Foundation: tooling, `tasks.py`, development and test Compose stacks, CI, settings and health endpoints | Done |
| P1 | Accounts and workspaces (backend): sessions, account tokens, roles, invitations, Celery, throttles | Done |
| P2 | Frontend foundation: account and workspace screens, UI kit, API code generation, nginx edge with CSP | Done |
| P3 | Maps and operations core: contracts, constraints, operation log, undo and redo, export, duplicate, demo seed | Done |
| P4 | Realtime: tickets, WebSocket consumer, revocation, commit-ordered broadcast, presence, rate limits, benchmark | Done |
| P5 | Map editor: store and operation queue, SVG canvas, layouts, shortcuts, presence, history, export | Done |
| P6 | Hardening: performance budgets, security checklist, Schemathesis, axe checks, full Playwright suite in CI | Done |
| P7 | Release readiness: production Compose file with nginx and Uvicorn workers, tested backup and restore, documented rollback, final docs and ADRs, final report with known limitations | Done |

The project is complete: every phase of the plan is done. The production stack, backups, restore and rollback are described in [docs/operations.md](docs/operations.md), and the decisions taken at release are in [ADR 0018](docs/adr/0018-release-decisions-and-accepted-deviations.md).

### Known limitations

- **Rollback across releases is untested:** backup, restore and the round trip are tested in CI, but with only one release so far, a rollback across two real schema versions has not been exercised; the procedure in [docs/operations.md](docs/operations.md) is reviewed, not tested.
- **Single-host production:** `compose.prod.yaml` runs one PostgreSQL and one Redis on one host, with no replication, automatic failover or zero-downtime deploy. Backups are taken by the operator (`uv run tasks.py backup`, by hand or from cron); retention and off-host copies are the operator's job. See [docs/operations.md](docs/operations.md).
- **Account deactivation:** there is no self-service account deactivation and no UI for it; operators use the `deactivate_user` management command, which refuses to leave a workspace with other active members without an active owner.
- **Ownership handover:** there is no one-step transfer of ownership. An owner makes another member an owner from the members page and then steps down or leaves.
- **Undoing separate deletions:** when two users delete the two ends of a cross-link and each undoes their own deletion, the nodes come back but the link stays deleted, because each undo revives only what its own deletion removed ([ADR 0018](docs/adr/0018-release-decisions-and-accepted-deviations.md)).
- **Browsers and assistive technology:** every browser test runs in Chromium (Playwright's Desktop Chrome profile). Firefox and Safari are untested, and accessibility is checked with axe and keyboard tests, not with real screen readers.
- **Frame time on hosted CI runners:** frame delivery on GitHub-hosted runners varies from run to run (the same commit dropped 2 to 24 % of frames), so there the delivery checks are reported in the job summary but not enforced. The main-thread work budget stays a hard gate on every runner, and all frame checks are enforced locally and on self-hosted runners ([docs/performance.md](docs/performance.md), "Frame delivery on hosted runners").
- **Accepted session residuals:** two rare multi-tab cases are accepted rather than fixed: an extra, harmless refresh after a tab closes mid hand-over, and a tab that keeps an adopted session when its confirmation request fails offline ([ADR 0010](docs/adr/0010-browser-session-handling.md), [ADR 0018](docs/adr/0018-release-decisions-and-accepted-deviations.md)).
- **Demo data:** the demo accounts and their password are published; `demo` and `seed` are for local databases only.

## Project structure

```text
lattice/
├── backend/               Django project: apps (accounts, workspaces, maps, operations, exports, realtime), common/, config/, scripts/, tests/
├── frontend/              Angular app (core, shared, features), development proxy, edge image, Playwright tests
├── deploy/               Edge (nginx) configuration and checks, production env example
├── tools/codegen/         TypeScript generator for the API types and message validators
├── contracts/             OpenAPI contract (generated), WebSocket protocol, shared JSON Schemas
├── docs/                  Architecture, ADRs, operations guide, performance budgets, security checklist, screenshots
├── .github/workflows/     CI: the ci workflow
├── compose.yaml           Development stack
├── compose.test.yaml      Isolated test stack with the HTTPS edge
├── compose.prod.yaml      Production stack
├── tasks.py               Task runner
└── .env.example
```

- `backend/` — Django project and settings, the `accounts`, `workspaces`, `maps`, `operations`, `exports`, and `realtime` apps under `backend/apps/`, shared helpers in `backend/common/` (errors, pagination, ASGI body limit, email, tasks, health, logging), Celery configuration, container image definition, and Python dependency configuration.
- `frontend/` — Angular app (`src/app/core` for the HTTP and session layer, `src/app/shared` for the UI kit and theme, `src/app/features` for screens), development proxy, the edge image definition (`frontend/Dockerfile`), and Playwright browser tests.
- `deploy/nginx/` — nginx configuration of the edge, a build step that removes the inline script from `index.html`, a self-signed certificate script for the test stack, and the `check_edge.py`, `check-csp.mjs`, and `check_edge_logs.py` checks; `deploy/prod.env.example` is the production environment template.
- `tools/codegen/` — TypeScript tooling that generates API types from OpenAPI (output: `frontend/src/app/core/http/api.types.ts`).
- `contracts/` — the OpenAPI contract of the REST API (`contracts/openapi.yaml`, generated, not edited by hand), the operation protocol (`contracts/ws-protocol.md`), and the JSON Schemas of operations and map state (`contracts/shared-types/`, exported from the backend models).
- `docs/` — architecture notes (`docs/architecture.md`), architecture decision records (`docs/adr/`), the operations guide (`docs/operations.md`), performance budgets (`docs/performance.md`), the security checklist (`docs/security-checklist.md`), and the README screenshots (`docs/images/`).
- `compose.yaml`, `compose.test.yaml`, `compose.prod.yaml` — development, isolated test, and production service stacks.
- `tasks.py` — cross-project task runner.

## Documentation

| Document | Contents |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Components, backend structure, authentication, rate limiting, maps and operations, realtime, API endpoints, frontend and editor, edge, test layers |
| [docs/adr/README.md](docs/adr/README.md) | Index of the architecture decision records 0001 to 0018 (monorepo, ASGI stack, sessions, rate limiting, ownership, invitations, signal stores, UI kit, edge and CSP, browser sessions, concurrency, ordering keys, undo, client ids, realtime tickets, token bucket, client reconciliation and SVG canvas, release decisions and accepted deviations) and the topics each one decides |
| [docs/operations.md](docs/operations.md) | Production stack: deploy, configuration, proxy trust, backup, restore, release and rollback, the smoke run |
| [docs/performance.md](docs/performance.md) | Performance budgets: method, where they are enforced, latest numbers |
| [docs/security-checklist.md](docs/security-checklist.md) | Every security checklist item with its status and evidence |
| [contracts/](contracts/) | `openapi.yaml` (generated), `ws-protocol.md`, `shared-types/` |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Branches and commits, gates before a pull request, conventions, contract and schema changes, the raw SQL inventory |

## Configuration

Local settings go in `.env` at the repository root (see [.env.example](.env.example)); the task runner exports them to every command, and variables already set in the environment take precedence.

### Ports

| Service | Default host port | Override |
| --- | ---: | --- |
| Angular development server | 4200 | `npm run start -- --port <port>` |
| Django backend | 8000 | `LATTICE_BACKEND_PORT` |
| PostgreSQL | 5432 | `LATTICE_DB_PORT` |
| Redis | 6379 | `LATTICE_REDIS_PORT` |
| Mailpit web UI | 8025 | `LATTICE_MAILPIT_UI_PORT` |
| Mailpit SMTP | 1025 | `LATTICE_MAILPIT_SMTP_PORT` |
| Test PostgreSQL | 55432 | `LATTICE_TEST_DB_PORT` |
| Test Redis | 56379 | `LATTICE_TEST_REDIS_PORT` |
| Test Mailpit web UI | 58025 | `LATTICE_TEST_MAILPIT_UI_PORT` |
| Test Mailpit SMTP | 51025 | `LATTICE_TEST_MAILPIT_SMTP_PORT` |
| Test backend | 58000 | `LATTICE_TEST_BACKEND_PORT` |
| Test edge (HTTPS) | 58443 | `LATTICE_TEST_EDGE_PORT` |
| End-to-end Angular server | 4300 | `E2E_PORT` |
| End-to-end stub backend | 4301 | `E2E_STUB_PORT` |

If a host port is busy, set its corresponding override in `.env`. For example, when PostgreSQL port 5432 is taken, set `LATTICE_DB_PORT=5433` and change the port in `LATTICE_DATABASE_URL` to match; do the same with `LATTICE_REDIS_PORT` and `LATTICE_REDIS_URL` for Redis. Containers keep using the internal ports, so the backend container is unaffected. The `lint`, `typecheck`, and `test` targets honour only the `LATTICE_TEST_*` port overrides. Compose ports bind to loopback.

The Angular development proxy (`frontend/proxy.conf.json`) always targets `127.0.0.1:8000`; if you change `LATTICE_BACKEND_PORT`, edit that file as well.

### Environment variables

`.env.example` lists the development values. Runtime backend settings are read from `LATTICE_SECRET_KEY`, `LATTICE_DEBUG`, `LATTICE_ALLOWED_HOSTS`, `LATTICE_ALLOWED_ORIGINS`, `LATTICE_DATABASE_URL`, `LATTICE_REDIS_URL`, `LATTICE_LOG_LEVEL`, `LATTICE_EMAIL_URL`, `LATTICE_EMAIL_FROM`, `LATTICE_FRONTEND_URL`, and `LATTICE_DEV_INSECURE_COOKIE`, and the optional limit variables below. The development Compose stack also reads `LATTICE_DB_NAME`, `LATTICE_DB_USER`, `LATTICE_DB_PASSWORD`, and the development port variables above. Test-stack port overrides use the `LATTICE_TEST_` prefix, including `LATTICE_TEST_EDGE_PORT` (default 58443), the HTTPS port of the edge, which is also used in the test backend's allowed origins and frontend URL. `DJANGO_SETTINGS_MODULE` selects the Django settings layer (`config.settings.dev`, `config.settings.prod`, or `config.settings.test`). `LATTICE_NODE_DIR` optionally points to a directory containing Node.js and npm. Domain limits are optional variables with the defaults shown: `LATTICE_MAX_NODES_PER_MAP` (10000 live nodes), `LATTICE_MAX_TREE_DEPTH` (256 levels including the root), `LATTICE_MAX_LINKS_PER_MAP` (20000), `LATTICE_MAX_MAPS_PER_WORKSPACE` (1000, archived maps included), `LATTICE_MAX_NODE_TEXT_LENGTH` (2000 characters), `LATTICE_MAX_LINK_LABEL_LENGTH` (200), `LATTICE_MAX_STYLE_BYTES` (4096), and `LATTICE_MAX_SETTINGS_BYTES` (8192). The last four can only be lowered, never raised above these defaults. Two further optional variables bound exports: `LATTICE_MAX_EXPORT_BYTES` (largest export document, default 67108864, 1 MiB to 1 GiB) and `LATTICE_MAX_CONCURRENT_EXPORTS` (exports in progress per user, default 2, 1 to 20). All of them are forwarded by `compose.yaml` and `compose.test.yaml` when set, and are read by a backend started with them in its environment or in `.env`. Existing process environment values take precedence over `.env` values, and empty values in `.env` are treated as unset.

Settings are validated at startup; invalid values stop the process with a message that names the variable but not its value. `LATTICE_SECRET_KEY` must be at least 32 characters. `LATTICE_ALLOWED_HOSTS` and `LATTICE_ALLOWED_ORIGINS` are comma-separated, and origins look like `scheme://host[:port]` without a path. `LATTICE_DATABASE_URL` must be a `postgresql://` URL and `LATTICE_REDIS_URL` a `redis://` or `rediss://` URL. Query options on these URLs are checked against an allowlist and anything else is rejected. PostgreSQL accepts `sslmode`, `sslrootcert`, `sslcert`, `sslkey`, `sslcrl`, `application_name`, `connect_timeout`, and `target_session_attrs`. Redis accepts `ssl_cert_reqs`, `ssl_ca_certs`, and `ssl_check_hostname`, which require `rediss://`. `LATTICE_EMAIL_URL` is `console:` (print messages to stdout; the default) or an `smtp://`, `smtp+starttls://`, or `smtps://` URL with a host, optional credentials and port, and no path or query; the development stack points it at Mailpit. `LATTICE_EMAIL_FROM` is the sender address, for example `Lattice <no-reply@localhost>`. `LATTICE_FRONTEND_URL` is the origin of the web app used in links sent by email; when unset it defaults to the first allowed origin. `LATTICE_DEV_INSECURE_COOKIE` (default `false`) is optional and only honoured by the development settings: it makes the refresh cookie a non-`Secure` cookie named `lattice_rt_dev`, for development over plain `http://` on hosts other than `localhost`. The production settings layer additionally rejects debug mode, short or `insecure`-prefixed secret keys, wildcard hosts, non-HTTPS origins, a non-HTTPS frontend URL, a `console:` email URL, and `LATTICE_DEV_INSECURE_COOKIE=true`.

The `lint`, `typecheck`, and `test` targets run the backend with a fixed configuration that points at the test stack, so `.env` and exported `LATTICE_*` values (other than `LATTICE_TEST_*`) do not affect them.

The example credentials are for local development only. Do not use them for a deployed environment.

Realtime settings shown in `.env.example` are optional: `LATTICE_MAX_SOCKETS_PER_USER` (10 open sockets per user), `LATTICE_RATE_LIMIT_OPERATIONS_PER_SECOND` (20), `LATTICE_RATE_LIMIT_OPERATIONS_BURST` (50), `LATTICE_RATE_LIMIT_PRESENCE_PER_SECOND` (10), `LATTICE_RATE_LIMIT_PRESENCE_BURST` (10), and `LATTICE_PRESENCE_TTL_SECONDS` (30). The operation bucket is shared by REST submissions, undo, redo, and WebSocket submissions; socket submissions also use a per-connection bucket.

### Demo data (local use only)

`uv run tasks.py seed` creates, in the development database, three verified demo accounts (`demo-owner@example.com`, `demo-editor@example.com`, `demo-viewer@example.com`, one per workspace role), a workspace with the slug `demo`, and several demo maps. It always uses the development settings, is idempotent, and `--password <value>` sets the accounts' password instead of the published default. The accounts and default password are public, so use this target only against a local development database: the underlying management command refuses to run with production settings unless `--allow-production` is passed to `manage.py seed_demo` directly. That flag prints a warning first, because the run creates or reactivates the demo accounts, resets their passwords to the demo password, verifies their emails, and gives them their roles; anyone who knows the password can then sign in as them.

## Contributing

This is a personal portfolio project and is not open for outside contributions at the moment; issues and suggestions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) describes the workflow: one branch per change, small Conventional Commits (`feat`, `fix`, `docs`, `test`, `build`), the gates to run before a pull request, and green CI before merge. `contracts/openapi.yaml`, `contracts/shared-types/` and the generated TypeScript are never edited by hand; regenerate them with `uv run tasks.py openapi`, because CI fails when they differ from what the code produces.

## License

Released under the [MIT License](LICENSE).
