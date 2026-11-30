# Contributing

Keep changes focused and describe the current repository behavior accurately.

Section references in code comments and documents (for example "specification 2.3" or "section 9") point to the unpublished engineering specification the project was built from. Its public equivalents are `docs/architecture.md`, `contracts/` and `docs/security-checklist.md`, which reproduces section 9; deliberate differences from the specification are recorded in [ADR 0018](docs/adr/0018-release-decisions-and-accepted-deviations.md).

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

## Frontend conventions

- Mark every user-visible string for translation with `$localize` and an explicit id (for example `` $localize`:@@title.login:Sign in` ``), in templates with the `i18n` attribute; the source locale is English.
- Keep server state in signal stores (`@ngrx/signals`) and API access in `src/app/core/http`; components read signals. Do not store tokens or other secrets in `localStorage`, `sessionStorage`, or URLs; one-time tokens from email links live in the URL fragment and are handled as described in `docs/architecture.md`.
- Build interface elements from `src/app/shared/ui` and the design tokens in `src/styles/tokens.css`; do not hard-code colors.
- Unit tests must not depend on run order. The runner shares one jsdom and one clock between spec files, so a spec that uses fake timers must restore real timers (`vi.useRealTimers()`) before it ends, and specs that touch shared state start from a clean one (for example with `beforeEach`).
- Check visual changes headless: use the Playwright runs below or a headless Chromium script, never a visible browser window.

## Running each test layer

- Backend and frontend unit tests: `uv run tasks.py test` (the backend part needs the PostgreSQL and Redis services of `compose.test.yaml`; see the README).
- Browser tests against a stub backend: `uv run tasks.py e2e`.
- Edge checks (headers, CSP, routing, body limit) on the HTTPS test stack: `uv run tasks.py edge`.
- Full-stack browser tests through the edge: `uv run tasks.py e2e-fullstack`, optionally with Playwright test filters; add `--keep` to leave the stack running for debugging. Tests in `frontend/e2e/fullstack` run one at a time and read emails from Mailpit.

The last two build and start the whole test stack and remove it afterwards. Browsers are installed once with `npx playwright install chromium` in `frontend/`.

## API contract changes

The OpenAPI schema is generated from the Django backend, and TypeScript API types are generated from that schema. After changing API declarations, regenerate both with:

```sh
uv run tasks.py openapi
```

This validates the schema with warnings treated as errors, writes `contracts/openapi.yaml`, exports the JSON Schemas of the operation models to `contracts/shared-types/` (`manage.py export_shared_types`), and runs the code generator in `tools/codegen`, which writes `frontend/src/app/core/http/api.types.ts` and the message types and validators in `frontend/src/app/core/ws/generated/`. Include the regenerated files with the change. The operation contract models in `backend/apps/operations/schemas.py` are the single source for the shared types; when behavior described in `contracts/ws-protocol.md` changes, update that document in the same pull request. CI regenerates these files and fails if generated output differs.

## Backend conventions

Each backend app keeps HTTP handling in `views.py` and `serializers.py`, reads in `selectors.py`, and writes in `services.py` (see `docs/architecture.md`). Services raise the domain exceptions from `backend/common/exceptions.py`, never DRF or Django HTTP exceptions. A change to a model needs a migration, and CI fails if a migration is missing. New list endpoints use the shared keyset pagination and declare their allowed `ordering_fields`. New throttle rates are added to `DEFAULT_THROTTLE_RATES` in `backend/config/settings/base.py`.

## Local services

The task runner also provides `uv run tasks.py up`, `uv run tasks.py up --deps-only`, and `uv run tasks.py down` (optionally with `--volumes`) for local services, and `uv run tasks.py migrate` to apply database migrations. The complete available target list is `up`, `down`, `migrate`, `lint`, `typecheck`, `test`, `e2e`, `edge`, `e2e-fullstack`, `seed`, `demo`, `bench`, `openapi`, `backup`, `restore`, and `prod-smoke`. The last three cover the production stack: `backup` and `restore` write and replay a `pg_dump` of a stack's database, and `prod-smoke` builds and checks `compose.prod.yaml` with throwaway values, including a backup and restore round trip (CI job `prod-smoke`). See [docs/operations.md](docs/operations.md).

## Schema changes (expand/contract)

Split destructive schema changes across releases. Destructive changes include dropping or renaming a column or table, adding `NOT NULL` without a default to an existing table, and narrowing a type. In the expand release, add the new shape, backfill it, and dual-read/write as needed. In a later contract release, drop the old shape only after no deployed code reads it. The destructive-migration guard in `backend/tests/security/test_raw_sql.py` must get a reviewed allowlist entry in the same change. Migrations must run from a clean database and pass `makemigrations --check`; both checks already run in CI.

## Raw SQL

Only parameterised constant SQL is allowed. The reviewed inventory is pinned by `backend/tests/security/test_raw_sql.py`: the recursive CTEs in `backend/apps/maps/selectors.py`; constraint DDL in migrations; row-level lock reads (`FOR SHARE` / `FOR KEY SHARE`; row locks for update go through the ORM's `select_for_update()`) in `backend/apps/maps/locking.py` and `backend/apps/accounts/locks.py`; transaction-local `set_config` timeouts in `backend/common/db.py`; the isolation-level read in `backend/apps/maps/locking.py`; and the health probe `SELECT 1` in `backend/common/health.py`. Adding raw SQL requires updating that inventory in the same reviewed change.

The specification allows only the recursive CTEs and the constraint DDL. The other entries are accepted in [ADR 0018](docs/adr/0018-release-decisions-and-accepted-deviations.md) (decision 2); a new statement needs a change to that ADR in the same pull request. See also item 17 in [the security checklist](docs/security-checklist.md#17-no-raw-sql-except-the-reviewed-cte-and-constraint-ddl-ordering-fields-allowlisted--verified-adr-0018).
