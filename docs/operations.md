# Operations

How to run Lattice in production with `compose.prod.yaml`, back it up, restore it and roll a
release back. The production stack runs on one Docker host. TLS ends at the nginx edge. The
edge serves the Angular build and proxies `/api`, `/ws`, `/healthz` and `/readyz` to the
backend, all on one origin. The edge configuration in `deploy/nginx` is the same one the test
stack uses. Only environment values differ.

| Service | Image | Role |
|---|---|---|
| `edge` | `lattice-edge:<tag>` (target `edge`) | nginx 1.30.8, TLS, CSP, static files, proxy. The only published ports. |
| `backend` | `lattice-backend:<tag>` | uvicorn with `--workers N`: REST and WebSocket (Django + Channels). |
| `worker` | `lattice-backend:<tag>` | Celery worker (mail). |
| `beat` | `lattice-backend:<tag>` | Celery beat with the heartbeat scheduler and its liveness probe. |
| `migrate` | `lattice-backend:<tag>` | One-shot `manage.py migrate`. The application starts only after it succeeds. |
| `db` | `postgres:19.0` | Data in the named volume `pgdata`. |
| `redis` | `redis:8.12.0` | Broker, channel layer, throttles, presence (append-only file in `redisdata`). |

Mailpit and the development defaults are not part of the production stack.

## Deploy

1. Copy the example configuration and fill in every value. Git ignores `.env.*`, so the file
   stays out of the repository:

   ```sh
   cp deploy/prod.env.example .env.prod
   ```

   Every secret is required (`${VAR:?}` in the compose file) and has no default, so a missing
   value stops `docker compose` before anything starts. The production settings also refuse an
   unsafe configuration at startup: debug on, a short or `insecure` secret key, `*` in the
   allowed hosts, `http://` origins, or the console mailer.
2. Put the certificate chain and the private key in `LATTICE_TLS_DIR` as `tls.crt` and
   `tls.key`. The edge runs as uid 101, which must be able to read them. Production always
   uses a real certificate. The self-signed image target is for the test stack only.
3. Build (or pull) the images for the release tag and start the stack:

   ```sh
   docker compose -f compose.prod.yaml --env-file .env.prod build
   docker compose -f compose.prod.yaml --env-file .env.prod up --detach --wait
   ```

   `--wait` returns once the migration has finished and every service reports healthy: the
   edge, the backend (`/healthz` inside the container), the worker (`celery inspect ping`), beat
   (heartbeat age) and the stores.

## Configuration

The full list with comments is in `deploy/prod.env.example`. The backend variables
(`LATTICE_*`, validated at startup by `backend/config/env.py`) are described in
`.env.example`.

| Variable | Purpose |
|---|---|
| `LATTICE_IMAGE_TAG` | Immutable release tag of both images (a version or commit id, never `latest`). |
| `LATTICE_ALLOWED_HOSTS`, `LATTICE_PUBLIC_ORIGIN` | Public host name(s) and the `https://` origin (allowed origins, links in mail). |
| `LATTICE_SECRET_KEY`, `LATTICE_DB_PASSWORD`, `LATTICE_EMAIL_URL` | Secrets, required. The database password must be URL-safe. |
| `LATTICE_TLS_DIR` | Host directory with `tls.crt` and `tls.key`. |
| `LATTICE_WEB_WORKERS`, `LATTICE_WORKER_CONCURRENCY` | uvicorn worker processes and Celery children. |
| `LATTICE_DB_POOL_MIN_SIZE`, `LATTICE_DB_POOL_MAX_SIZE`, `LATTICE_DB_POOL_TIMEOUT` | psycopg pool of one process (see Sizing). |
| `LATTICE_DB_MAX_CONNECTIONS` | PostgreSQL `max_connections`. |
| `LATTICE_EDGE_SUBNET`, `LATTICE_EDGE_IP_RANGE`, `LATTICE_EDGE_ADDRESS` | The edge network (see Proxy trust). |

### Proxy trust

The edge overwrites `X-Forwarded-For` and `X-Forwarded-Proto` on every proxied request. The
backend trusts those headers from exactly one address: the edge's fixed address on the `edge`
network (`--forwarded-allow-ips` and `FORWARDED_ALLOW_IPS`, never `*`). The backend gets its
own address on that network from `LATTICE_EDGE_IP_RANGE`, which leaves the edge address free.
The client IP that the throttles see and the request scheme that the HTTPS redirect and secure
cookies depend on both come from uvicorn's trusted-proxy handling. Django does not read
`X-Forwarded-Proto` itself (`SECURE_PROXY_SSL_HEADER` is unset), so a peer that reaches the
backend directly cannot claim HTTPS. The test stack uses the same setting, and the edge check
(`deploy/nginx/check_edge.py --backend`) tests it.

If `172.31.240.0/29` clashes with a network on the host, set the subnet, the range and the
edge address together.

The stores sit on the `data` network, which is internal: it has no route out and publishes no
ports. Only the worker has a second network, `egress`, for the SMTP relay.

### Sizing

Every uvicorn worker and every Celery child is its own process with its own psycopg pool.
PostgreSQL has to accept the sum of all pools:

```
web      = LATTICE_WEB_WORKERS        x LATTICE_DB_POOL_MAX_SIZE
celery   = (LATTICE_WORKER_CONCURRENCY + 1) x 2    (worker pool max size is 2)
beat     = 1
total    = web + celery + beat + migrate (one-off, finished before the app starts)
required: total + a margin for backups and psql  <  LATTICE_DB_MAX_CONNECTIONS - 3 (reserved)
```

With the defaults (2 workers, pool max size 10, concurrency 2), that is 20 + 6 + 1 = 27
connections against `max_connections=100`. When you add web workers (about one per CPU core),
lower the pool size or raise `max_connections`. A request that finds its process's pool
exhausted waits `LATTICE_DB_POOL_TIMEOUT` seconds and then fails with 503. That failure points
at a pool that is too small for the per-process concurrency, not at a database that is down.

## Backup

```sh
uv run tasks.py backup                       # prod stack, reads .env.prod
uv run tasks.py backup --output /srv/backups/lattice.dump
uv run tasks.py backup --stack dev           # the development stack (compose.yaml)
```

The backup is a `pg_dump` in custom format, written by `pg_dump` inside the `db` container
and streamed to the host. No credentials appear on the host command line. The default
location is `backups/lattice-<stack>-<UTC time>.dump`, and that directory keeps its contents
out of git. The target never overwrites an existing file. It checks the archive header and
lists the archive with `pg_restore --list` before it reports success. `pg_dump` reads one
consistent snapshot, so the stack can keep running during a backup.

Production commands read their configuration only from the env file. `LATTICE_*` values from
a development `.env` or the shell are dropped, so they cannot leak into production
interpolation.

Copy dumps off the host. Redis is not backed up. It holds short-lived state (throttles,
tickets, presence) and the mail queue.

## Restore

```sh
uv run tasks.py restore backups/lattice-prod-20261130T010506Z.dump --yes           # leaves the app stopped
uv run tasks.py restore backups/lattice-prod-20261130T010506Z.dump --yes --start   # starts it again
```

Without `--yes` the target refuses and changes nothing. With it:

1. Preflight, before anything is stopped. The database name must match `[a-z_][a-z0-9_]*`
   and be at most 40 characters, so the derived names stay distinct and within PostgreSQL's
   63-byte limit. The dump must have a valid header and must list with `pg_restore --list`.
2. `backend`, `worker` and `beat` are stopped if they are running. The edge stays up and
   answers 502 meanwhile.
3. The dump is restored into a staging database that belongs to this run only,
   `<name>_restore_<UTC time>`, in a single transaction. If that name already exists, the
   restore stops and drops nothing. If the restore fails (for example, a dump whose last data
   block is cut off), only this run's staging copy is dropped, and the live database is
   untouched.
4. The swap runs in one transaction. The live database is closed to connections and renamed
   to `<name>_pre_<UTC time>`, and the staging copy is renamed to `<name>`. All of it commits
   or none of it does. There is never a state in which `<name>` is missing or closed. Earlier
   recovery copies are never dropped, and the script prints the ones it keeps. Every name
   reaches SQL through psql's quoting (`:"name"`, `:'name'`), never as pasted text.
   If psql reports an error, the COMMIT may still have gone through: the connection, or the
   answer to the COMMIT, can be lost after the commit. So the script connects again and looks
   the staging copy up by its OID. If it is now named `<name>`, the swap happened. If it still
   has its staging name, the swap did not happen. If there is no answer, the outcome is
   unknown.
5. Redis is flushed, because its tickets, presence, throttles and queued tasks describe the
   replaced state.
6. The services stay stopped unless `--start` is given, and the target prints the command
   that starts them. Leaving them stopped is the default because a rollback has to select
   the previous release before anything runs. Starting the current release would also start
   its `migrate` dependency against the restored database.

On a failure, the message says which database is live:

- **the restore failed before the swap:** the live database is unchanged, and the services
  stay stopped;
- **UNKNOWN whether the restored database is live:** this covers a swap whose outcome could
  not be checked, and a `docker compose exec` stream that broke. Do not start the
  application. List the databases (`psql -l` in the `db` container). Then either flush Redis
  and start the release, or rename the databases back;
- **the database was restored, but Redis was not flushed:** flush Redis before starting;
- **the database was restored, but starting failed** (`--start` only): the message lists
  exactly which services are running and which are not. Some services can be running at
  that point.

To undo a restore, rename the databases back (`ALTER DATABASE ... RENAME`) and run
`ALTER DATABASE <copy> WITH ALLOW_CONNECTIONS true`. Recovery copies use disk space until you
drop them:
`docker compose -f compose.prod.yaml --env-file .env.prod exec db dropdb -U lattice -- lattice_pre_<time>`.

Restore in a maintenance window. Open editors reconnect and load the restored snapshot. Their
unsent local edits from after the backup are lost, like everything else written after the
backup.

### What is tested, and what is not

`uv run tasks.py prod-smoke` (CI job `prod-smoke`) runs the round trip on a real production
stack:

1. Seed demo data with a random password, then read every map snapshot through the edge.
2. Stop the writers, fingerprint the database, and back it up. The fingerprint is the row
   count and md5 checksum of every table, plus every sequence position.
3. Destroy the database: remove the `db` container and the `pgdata` volume, then start an
   empty cluster.
4. Restore, and require an identical fingerprint.
5. Restore a copy of the dump with its last data block cut off. The preflight passes, the
   staging restore must fail, and the fingerprint must stay unchanged.
6. Start the stack, log in through the edge, and require the same map snapshots as before.

Unit tests with a fake docker (`backend/tests/test_tasks_release.py`) cover how the target
handles each outcome: preflight, unchanged, unknown, Redis flush, a full start and a partial
start. The restore script itself runs in a real POSIX shell against stub tools
(`backend/tests/test_tasks_restore_script.py`), with these cases:

- a staging name that is already taken;
- a broken dump;
- a swap error after a commit (the answer was lost);
- a swap error without a commit;
- a check that could not be made (unknown).

The swap transaction was checked by hand against PostgreSQL 19: a failing statement inside
it rolls both renames back.

**Not tested:** a rollback across two real releases with different schemas. The repository
has a single release so far, so no CI job builds two image tags and runs the procedure below
between them. The procedure follows from expand/contract and from the restore behaviour
above, and is untested until a second release exists.

## Release and rollback

A release is an immutable image tag. Build or pull both images under the new tag, set
`LATTICE_IMAGE_TAG` and run `up --detach --wait`. The `migrate` service applies the new
migrations before the new backend starts. Take a backup right before every upgrade
(`uv run tasks.py backup`).

Migrations follow expand/contract, so the previous release can still run against the
migrated schema:

- **Expand** (release N): add nullable columns, new tables and new indexes. Write the new
  shape, read both, and backfill in the background. Never rename or drop in the same release
  that starts using the new shape.
- **Contract** (release N+1 or later): drop the old shape only once no release you might roll
  back to still reads it. That includes the rollback target, not only the releases currently
  running.

**Rollback, normal case (schema still compatible):** set `LATTICE_IMAGE_TAG` back to the
previous tag and run `docker compose -f compose.prod.yaml --env-file .env.prod up --detach
--wait`. The old `migrate` finds no missing migration and exits, and nothing else changes.

**Rollback with a restore** (last resort: a contract step shipped too early, or a bad data
migration). Data written since the backup is lost.

1. Stop the writers so that nothing writes to the bad state:
   `docker compose -f compose.prod.yaml --env-file .env.prod stop backend worker beat`.
2. Select the previous release: set `LATTICE_IMAGE_TAG` in `.env.prod` back to the previous
   tag. Make sure both images of that tag are present (`docker image ls`, or `pull`).
3. Restore the backup taken before the upgrade, without starting anything:
   `uv run tasks.py restore backups/<pre-upgrade dump> --yes`.
4. Start the previous release: `docker compose -f compose.prod.yaml --env-file .env.prod up
   --detach --wait`. Its `migrate` runs against the restored schema, which is the one it
   shipped with, so it has nothing to apply.

Django's `migrate <app> <migration>` can reverse a migration that has a reverse operation. A
rollback does not depend on it.

## Smoke run

```sh
uv run tasks.py prod-smoke             # build, start, check, round-trip a backup, remove
uv run tasks.py prod-smoke --browser   # also render the app in headless Chromium (CSP)
```

The smoke run uses its own compose project (`lattice-prod-smoke`), loopback ports 59443 and
59080, and its own subnet. It uses throwaway secrets and a one-day certificate made by
`openssl` in a `postgres:19.0` container. It checks the following:

- the edge (`deploy/nginx/check_edge.py`): CSP, headers, routing, the 413 body, `/ws/` and
  the account flow;
- that every container's main process runs as a non-root user;
- that the backend runs the configured number of uvicorn workers and trusts exactly the edge
  address;
- `manage.py check --deploy`;
- the backup round trip described above, including the failed restore of a truncated dump.

At the end it runs `down --volumes` and fails if any container, network or volume of the
project is left behind.

## Known limitations

- One host, one PostgreSQL, one Redis: no replication or automatic failover. Backups are
  manual or scheduled by the operator (cron with `uv run tasks.py backup`). Retention and
  off-host copies are the operator's job too.
- Redis has no password. It is only reachable on the internal `data` network.
- No zero-downtime deploy: `up` recreates the backend, and open WebSocket connections
  reconnect.
