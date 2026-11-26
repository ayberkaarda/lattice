# Lattice

Lattice is a real-time collaborative mind-mapping app, with a Django backend and an Angular frontend.

## Status

**Phase 2: frontend foundation on top of the Phase 1 backend.** The backend provides email-and-password accounts (registration, email verification, login, refresh and logout, password reset and change, profile), workspaces with members, roles, and email invitations, and background email delivery. The Angular app now has the screens for them: sign-in, registration, email verification, password reset, account settings, the workspace list, workspace creation, and per-workspace overview, members, invitations, and settings pages, built on an in-house UI kit with light and dark themes. A production-style edge (nginx with TLS, a Content-Security-Policy, and security headers) and full-stack browser tests run against the test stack. The REST API is described by `contracts/openapi.yaml`, generated from the backend (`uv run tasks.py openapi`) and checked in CI. Mind maps, the map editor, collaboration, and application-level real-time behavior are planned; they are not implemented today, and the `/ws` route is proxied infrastructure only.

## Prerequisites

- Python **3.14.10** and `uv`.
- Node.js **26.13.1**, which ships npm **11.20.0**.
- Docker with the Docker Compose plugin, for the development services and backend container.

The task runner can use Node/npm from `PATH`, or from the directory named by `LATTICE_NODE_DIR`.

## Quick start

Copy `.env.example` to `.env` at the repository root, then adjust the values for your machine if needed. Start the development stack: PostgreSQL, Redis, Mailpit, and the application services built from `backend/Dockerfile`. These are `migrate` (applies migrations once and exits), `backend` (the API), `worker` (Celery worker that sends email), and `beat` (Celery scheduler for hourly cleanup of expired tokens, sessions, and invitations). The backend, worker, and beat wait for `migrate` to finish.

```sh
uv run tasks.py up
```

Start the Angular development server in another terminal. Install the dependencies once first:

```sh
cd frontend
npm ci
npm run start
```

Open http://localhost:4200. The development server proxies `/api` to the backend on port 8000, so the app and the API share one origin; register an account, then read the verification email in Mailpit (http://localhost:8025) and follow its link. The refresh cookie is `__Host-` prefixed and `Secure`, which browsers accept on `localhost`; only for another plain-`http://` host set `LATTICE_DEV_INSECURE_COOKIE=true`.

Run a task through the repository task runner with `uv run tasks.py <target>`. Available targets are `up`, `down`, `migrate`, `lint`, `typecheck`, `test`, `e2e`, `edge`, `e2e-fullstack`, and `openapi`; `uv run tasks.py --help` and `uv run tasks.py <target> --help` describe them. Use `uv run tasks.py up --deps-only` to start only PostgreSQL, Redis, and Mailpit. `uv run tasks.py migrate` applies migrations to the development database from your host (it needs the database running and `.env` pointing at it). Stop the stack with `uv run tasks.py down`; add `--volumes` to also delete the data volumes.

The test target does not start services. It expects the PostgreSQL and Redis services from `compose.test.yaml` to be running, for example:

```sh
docker compose -f compose.test.yaml up --detach --wait db redis
docker compose -f compose.test.yaml down --remove-orphans
```

The first command starts them and the second stops them. The test stack has its own project name, ports, and credentials, and its data is held in memory and discarded when it stops.

### Test stack over HTTPS

`compose.test.yaml` also contains the full application: `migrate`, `backend`, `worker`, `beat`, and an `edge` container (nginx serving the production Angular build and proxying `/api`, `/ws`, `/healthz`, and `/readyz` to the backend). The backend runs with the production settings behind the edge, so the stack is served over HTTPS at `https://localhost:58443` with a self-signed certificate generated in memory when the edge starts; browsers will warn about it, and the checks below ignore the warning. Two targets drive it, build the images, and remove the stack afterwards unless `--keep` is given:

- `uv run tasks.py edge` checks routing, headers, the Content-Security-Policy, the request body limit, and an account flow through the edge (`deploy/nginx/check_edge.py`), then loads the app in headless Chromium and fails on any CSP violation (`deploy/nginx/check-csp.mjs`).
- `uv run tasks.py e2e-fullstack [filters]` runs the full-stack Playwright tests in `frontend/e2e/fullstack` against the same stack, reading emails from Mailpit. Optional arguments are Playwright test filters.

Both need Docker and, in `frontend/`, the browser installed once with `npx playwright install chromium`.

## Ports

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

## Environment variables

`.env.example` lists the development values. Runtime backend settings are read from `LATTICE_SECRET_KEY`, `LATTICE_DEBUG`, `LATTICE_ALLOWED_HOSTS`, `LATTICE_ALLOWED_ORIGINS`, `LATTICE_DATABASE_URL`, `LATTICE_REDIS_URL`, `LATTICE_LOG_LEVEL`, `LATTICE_EMAIL_URL`, `LATTICE_EMAIL_FROM`, `LATTICE_FRONTEND_URL`, and `LATTICE_DEV_INSECURE_COOKIE`. The development Compose stack also reads `LATTICE_DB_NAME`, `LATTICE_DB_USER`, `LATTICE_DB_PASSWORD`, and the development port variables above. Test-stack port overrides use the `LATTICE_TEST_` prefix, including `LATTICE_TEST_EDGE_PORT` (default 58443), the HTTPS port of the edge, which is also used in the test backend's allowed origins and frontend URL. `DJANGO_SETTINGS_MODULE` selects the Django settings layer (`config.settings.dev`, `config.settings.prod`, or `config.settings.test`). `LATTICE_NODE_DIR` optionally points to a directory containing Node.js and npm. Existing process environment values take precedence over `.env` values, and empty values in `.env` are treated as unset.

Settings are validated at startup; invalid values stop the process with a message that names the variable but not its value. `LATTICE_SECRET_KEY` must be at least 32 characters. `LATTICE_ALLOWED_HOSTS` and `LATTICE_ALLOWED_ORIGINS` are comma-separated, and origins look like `scheme://host[:port]` without a path. `LATTICE_DATABASE_URL` must be a `postgresql://` URL and `LATTICE_REDIS_URL` a `redis://` or `rediss://` URL. Query options on these URLs are checked against an allowlist and anything else is rejected. PostgreSQL accepts `sslmode`, `sslrootcert`, `sslcert`, `sslkey`, `sslcrl`, `application_name`, `connect_timeout`, and `target_session_attrs`. Redis accepts `ssl_cert_reqs`, `ssl_ca_certs`, and `ssl_check_hostname`, which require `rediss://`. `LATTICE_EMAIL_URL` is `console:` (print messages to stdout; the default) or an `smtp://`, `smtp+starttls://`, or `smtps://` URL with a host, optional credentials and port, and no path or query; the development stack points it at Mailpit. `LATTICE_EMAIL_FROM` is the sender address, for example `Lattice <no-reply@localhost>`. `LATTICE_FRONTEND_URL` is the origin of the web app used in links sent by email; when unset it defaults to the first allowed origin. `LATTICE_DEV_INSECURE_COOKIE` (default `false`) is optional and only honoured by the development settings: it makes the refresh cookie a non-`Secure` cookie named `lattice_rt_dev`, for development over plain `http://` on hosts other than `localhost`. The production settings layer additionally rejects debug mode, short or `insecure`-prefixed secret keys, wildcard hosts, non-HTTPS origins, a non-HTTPS frontend URL, a `console:` email URL, and `LATTICE_DEV_INSECURE_COOKIE=true`.

The `lint`, `typecheck`, and `test` targets run the backend with a fixed configuration that points at the test stack, so `.env` and exported `LATTICE_*` values (other than `LATTICE_TEST_*`) do not affect them.

The example credentials are for local development only. Do not use them for a deployed environment.

## Repository layout

- `backend/` — Django project and settings, the `accounts` and `workspaces` apps under `backend/apps/`, shared helpers in `backend/common/` (errors, pagination, ASGI body limit, email, tasks, health, logging), Celery configuration, container image definition, and Python dependency configuration.
- `frontend/` — Angular app (`src/app/core` for the HTTP and session layer, `src/app/shared` for the UI kit and theme, `src/app/features` for screens), development proxy, the edge image definition (`frontend/Dockerfile`), and Playwright browser tests.
- `deploy/nginx/` — nginx configuration of the edge, a build step that removes the inline script from `index.html`, a self-signed certificate script for the test stack, and the `check_edge.py` and `check-csp.mjs` checks.
- `tools/codegen/` — TypeScript tooling that generates API types from OpenAPI (output: `frontend/src/app/core/http/api.types.ts`).
- `contracts/` — the OpenAPI contract of the REST API (`contracts/openapi.yaml`, generated, not edited by hand).
- `docs/` — architecture notes (`docs/architecture.md`) and architecture decision records (`docs/adr/`).
- `compose.yaml`, `compose.test.yaml` — development and isolated test service stacks.
- `tasks.py` — cross-project task runner.

## Quality gates

Run the repository gates with `uv run tasks.py lint` (backend Ruff lint and format check, frontend lint and Prettier check), `uv run tasks.py typecheck` (backend mypy, frontend and codegen type-checks), and `uv run tasks.py test`. The test target runs backend, frontend, and codegen tests; it needs the test services running. Run `uv run tasks.py e2e` for the frontend browser tests against a stub backend (`frontend/e2e`, excluding the full-stack folder): it drives headless Chromium against the Angular development server and a stub backend, so it needs no Docker services, but the browser must be installed once with `npx playwright install chromium` in `frontend/`. Run `uv run tasks.py openapi` to validate and regenerate the schema and API types; it needs no running services.

The backend test configuration enforces a 90% coverage threshold. Frontend checks include linting, formatting, type-checking, tests, and a production build in CI. CI also checks migrations, Django deployment settings, generated contract diffs, dependency audits, and container configuration/builds.

## CI

Pull requests and pushes to `main` run backend lint and tests, frontend lint and tests/build, contract generation checks, end-to-end tests against a stub backend, the edge checks, full-stack browser tests through the edge, dependency audits, and image checks (backend image and production edge image). The nightly scheduled run executes only the dependency audits. Pull requests should have green CI before merge.
