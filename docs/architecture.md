# Architecture

## Current state

Lattice is a monorepo containing a Django backend, Angular frontend, service definitions, and API contract tooling. It is foundation-only today: the backend exposes health and readiness endpoints, while the OpenAPI contract contains no API paths. Mind-map data, editing, collaboration sessions, and real-time updates are planned and are not current components.

## Components

- **Backend (`backend/`)** — Django configured for ASGI and served by Uvicorn. Settings are layered (`dev`, `prod`, `test`) on a shared base that loads and validates runtime configuration from `LATTICE_*` environment variables (or the root `.env`); query options on the database and Redis URLs are checked against an allowlist. PostgreSQL is configured as the database and Redis is configured by URL. Current root URL routes expose `/healthz` (liveness, touches no dependency) and `/readyz` (checks PostgreSQL and Redis, returning 503 if either fails). The container image's `HEALTHCHECK` runs `python -m common.healthcheck`, a standard-library probe.
- **Frontend (`frontend/`)** — Angular served locally with its development proxy. The app and its development server are present; application-level mind-map behavior is planned.
- **Service stacks** — `compose.yaml` starts PostgreSQL, Redis, and Mailpit by default; the backend container is enabled with the `app` profile used by the task runner. `compose.test.yaml` defines a separate ephemeral test stack (in-memory data) with distinct host ports; the task runner's tests use its PostgreSQL and Redis services.
- **Contracts and code generation** — `contracts/openapi.yaml` is the OpenAPI 3.1 contract. `tools/codegen/` generates TypeScript API types from it into `frontend/src/app/core/http/api.types.ts`. The current schema has no paths.

## Development request routing

The Angular development server uses `frontend/proxy.conf.json`:

| Request path | Destination | Behavior |
| --- | --- | --- |
| `/api` and subpaths | `http://127.0.0.1:8000` | Proxied to the backend |
| `/ws` and subpaths | `http://127.0.0.1:8000` | Proxied with WebSocket forwarding enabled |
| `/healthz`, `/readyz` | `http://127.0.0.1:8000` | Proxied to backend health routes |

The WebSocket proxy route is infrastructure only; a real-time collaboration protocol and application behavior are planned. In the Compose network, the backend connects to PostgreSQL and Redis by service name. From the host, local backend settings use loopback addresses and configurable ports. The proxy targets are fixed to port 8000, the default `LATTICE_BACKEND_PORT`.

## Planned components

Mind-map APIs and persistence, collaborative editing, WebSocket event handling, and corresponding frontend experiences are planned. No implementation or contract endpoints for these features exist in the repository today.
