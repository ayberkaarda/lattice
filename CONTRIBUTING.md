# Contributing

Keep changes focused and describe the current repository behavior accurately. The backend currently covers accounts and workspaces; mind-map and collaboration features remain planned.

## Branches and commits

Use one branch per change. Keep commits small and use Conventional Commits, for example `docs: describe local development` or `fix: validate health response`.

## Before opening a pull request

Run the relevant repository gates:

```sh
uv run tasks.py lint
uv run tasks.py typecheck
uv run tasks.py test
uv run tasks.py e2e
```

The test target expects the PostgreSQL and Redis services in `compose.test.yaml` to be running (see the README for the commands). The end-to-end target runs the frontend Playwright smoke test headlessly against a stub backend; install the browser once with `npx playwright install chromium` in `frontend/`. A pull request should have green CI before merge.

## API contract changes

The OpenAPI schema is generated from the Django backend, and TypeScript API types are generated from that schema. After changing API declarations, regenerate both with:

```sh
uv run tasks.py openapi
```

This validates the schema with warnings treated as errors, writes `contracts/openapi.yaml`, and runs the code generator in `tools/codegen`, which writes `frontend/src/app/core/http/api.types.ts`. Include the regenerated contract and types with the change. CI regenerates these files and fails if generated output differs.

## Backend conventions

Each backend app keeps HTTP handling in `views.py` and `serializers.py`, reads in `selectors.py`, and writes in `services.py` (see `docs/architecture.md`). Services raise the domain exceptions from `backend/common/exceptions.py`, never DRF or Django HTTP exceptions. A change to a model needs a migration, and CI fails if a migration is missing. New list endpoints use the shared keyset pagination and declare their allowed `ordering_fields`. New throttle rates are added to `DEFAULT_THROTTLE_RATES` in `backend/config/settings/base.py`.

## Local services

The task runner also provides `uv run tasks.py up`, `uv run tasks.py up --deps-only`, and `uv run tasks.py down` (optionally with `--volumes`) for local services, and `uv run tasks.py migrate` to apply database migrations. The complete available target list is `up`, `down`, `migrate`, `lint`, `typecheck`, `test`, `e2e`, and `openapi`.
