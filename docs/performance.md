# Performance budgets

This page records how each performance budget is measured, where it is enforced and the latest
numbers. The node counts are benchmark workloads, not storage limits; the storage limit is
`MAX_NODES_PER_MAP`.

| Metric | Budget | Measured with | Enforced in CI |
|---|---|---|---|
| `GET /maps/{id}/snapshot/` (2 000 nodes) | p95 < 150 ms | `backend/scripts/bench_operations.py`, 200 requests after 20 warm-up requests | yes, `bench` job |
| `apply_operation` end to end (WS submit -> ack) | p95 < 80 ms server-side | `bench_operations.py`, 1 000 operations after 20 warm-up operations | yes, `bench` job |
| Broadcast latency to a second client | p95 < 200 ms | `bench_operations.py`, two WebSocket clients | yes, `bench` job |
| Layout of 5 000 nodes | < 50 ms (graded at p95) | Vitest bench, `frontend/src/app/features/map-editor/layout/layout.bench.ts` | yes, `frontend-test` job |
| Initial bundle, gzipped (main + vendor) | < 350 kB | `frontend/scripts/check-bundle-budget.mjs` on the production build stats | yes, `frontend-test` job |
| Frame time during pan/zoom, 2 000 nodes | <= 16 ms p95 | CDP performance trace in the full-stack Playwright suite, headless Chromium, culling and level of detail on | yes, `e2e-fullstack` job (`editor-frame-time.spec.ts`) |

## Running the measurements

```sh
uv run tasks.py bench                    # everything; the server part needs docker
uv run tasks.py bench --frontend-only    # layout benchmark and bundle check
uv run tasks.py bench --server-only -- --json bench.json   # extra args go to bench_operations.py
```

Single parts, from `frontend/`: `npm run bench`, then `npm run build:stats` followed by
`npm run bundle:check`. From `backend/`: `uv run python scripts/bench_operations.py --help`.

Every part exits non-zero when a budget is missed: the layout bench fails its test, the bundle
check exits 1, and `bench_operations.py` exits 3 when called with `--enforce-budgets` (which
`tasks.py bench` and CI always pass).

## Server: snapshot, submit -> ack, broadcast

**Method.** `bench_operations.py` seeds one owner, one viewer, a workspace and a map of 2 000
nodes (a breadth-first tree, root fan-out 10 and fan-out 8 below it, every tenth node styled)
with 100 cross-links. It then:

- fetches the snapshot 20 times unmeasured and 200 times measured, sequentially over one
  HTTP/1.1 keep-alive connection; the client round trip (request sent -> body read) is graded;
- submits 20 warm-up and 1 000 measured operations over WebSocket (about 30 % `node.create`,
  40 % `node.update_text`, 30 % `node.update_style`, seed 1), one operation in flight, paced at
  15 operations per second, below the server's 20/s rate limit (burst 50); any `op.reject` fails
  the run;
- records, on a second socket of the viewer, when each `op.broadcast` arrives; both sockets
  share one event loop, so a single clock times both ends.

Percentiles are nearest rank. The submit -> ack budget is server-side: in the local mode the
server runs through `scripts/bench_asgi.py`, a measurement-only ASGI wrapper (never used in a
deployment) that times the frame received by the application until the `op.ack` is handed to
uvicorn. Against a deployed server, such as the test stack in CI, that wrapper is absent and the
client round trip is graded instead; it is an upper bound of the server-side time.

**Where it runs.**

- CI (`bench` job, GitHub-hosted `ubuntu-24.04`, the image behind `ubuntu-latest` at the time of
  writing): the `compose.test.yaml` stack is built and the benchmark measures it through the
  nginx edge (`--base-url https://localhost:58443 --insecure`), seeding through the ORM straight
  into the stack's database. The table is written to the job summary and the JSON report is
  uploaded as the `bench-operations` artefact.
- Locally, without `--base-url`, the script starts throwaway `postgres:19.0` and `redis:8.12.0`
  containers named `lattice-bench-pg-<tag>` / `lattice-bench-redis-<tag>` on free loopback
  ports (never one of the test stack's host ports), migrates, serves the application with uvicorn
  and removes the containers at the end.

**Why the budgets are enforced on shared runners.** Shared runners are noisy, but the budgets
are wide compared with the measured p95 on a quiet machine (snapshot about 30 ms against 150 ms,
submit -> ack about 19 ms against 80 ms, broadcast about 20 ms against 200 ms in the Phase 4
run). Runner noise does not close that gap, while the regressions the budgets exist for (an
N+1 query in the snapshot, a blocking call on the socket path) do. If CI numbers come within
about 25 % of a budget, the job should switch to report-only (drop `--enforce-budgets`) until
the cause is understood, rather than be retried until green.

**Results.**

| Run | Runner | Snapshot p95 | Submit -> ack p95 | Broadcast p95 | Result |
|---|---|---|---|---|---|
| Local, 2026-11-29 | AMD Ryzen 5 7600 (12 logical CPUs), Windows 11, Python 3.14, PostgreSQL and Redis in Docker Desktop (WSL2); host busy with a running test stack and parallel test runs | 69.46 ms | 63.22 ms (server-side) | 67.28 ms | pass |
| CI, PR #7 run 46320666784, `bench` job | GitHub-hosted `ubuntu-latest` (ubuntu24 image 20261122.23), `compose.test.yaml` through the nginx edge | 54.09 ms | 28.08 ms (client round trip, an upper bound of the server-side time) | 28.82 ms | pass |

CI table (client round trips; snapshot: 20 warm-up + 200 requests; 1 000 operations at 15/s
requested, 14.85 achieved):

```
metric                        n  p50 ms  p95 ms  p99 ms  max ms        budget  result
-------------------------  ----  ------  ------  ------  ------  ------------  ------
snapshot                    200   25.13   54.09  112.75  179.52  p95 < 150 ms    pass
ws submit -> ack           1000   12.38   28.08   36.82   75.88   p95 < 80 ms    pass
broadcast to second client 1000   13.03   28.82   36.71   79.84  p95 < 200 ms    pass
```

Full local table (n = 200 snapshot requests, 1 000 operations; 15 ops/s requested, 12.94
achieved; no setting overrides):

```
metric                                   n  p50 ms  p95 ms  p99 ms  max ms        budget  result
------------------------------------  ----  ------  ------  ------  ------  ------------  ------
snapshot (client round trip)           200   38.80   69.46  140.92  267.07  p95 < 150 ms    pass
snapshot (server-side)                 200   38.24   68.87  140.38  266.47             -    info
ws submit -> ack (server-side)        1000   24.63   63.22  104.76  147.30   p95 < 80 ms    pass
ws submit -> ack (client round trip)  1000   25.32   63.85  105.33  148.00             -    info
broadcast to second client            1000   26.29   67.28  110.86  159.02  p95 < 200 ms    pass
broadcast (server-side)               1000   25.68   66.59  109.98  158.19             -    info
```

The same benchmark on the same machine without other load (Phase 4) measured p95 30.17 ms
(snapshot), 18.55 ms (submit -> ack, server-side) and 19.77 ms (broadcast). The 2026-11-29 run
shares the host with a running test stack and other test suites, which is why it is about three
times slower; on a Windows host the database and Redis also sit behind Docker Desktop's port
forwarding, and asyncio timers are coarse (about 15 ms), which is why the achieved operation
rate is below the requested 15/s.

## Layout of 5 000 nodes

**Method.** A plain Node Vitest benchmark (`vitest.bench.config.ts`, no Angular, no DOM) on the
framework-free layout code with an injected text measurer that returns a fixed box, so the
timings isolate the layout itself. Three trees of 5 000 nodes: balanced (four children per node),
wide (every node a child of the root) and deep (chains within the server's 256-level limit). Each
of the horizontal and radial layouts runs for at least 1 s and at least 50 invocations after
tinybench's warm-up. Every workload is graded on the p95 (nearest rank) of its per-invocation
samples: a single garbage collection pause is visible in the max column but does not fail the
run. Cross-module calls go through Vitest's module runner, so the samples are an upper bound of
the bundled code.

**Results** (`npm run bench`, local machine as above, Node 26.13.1):

```
workload             samples  mean ms  p50 ms  p95 ms  max ms       budget  result
-------------------  -------  -------  ------  ------  ------  -----------  ------
horizontal balanced      503     1.99    1.86    3.02    7.27  p95 < 50 ms    pass
radial balanced          471     2.12    2.02    2.92    4.54  p95 < 50 ms    pass
horizontal wide          540     1.85    1.62    3.22    9.86  p95 < 50 ms    pass
radial wide              501     2.00    1.77    3.28   11.61  p95 < 50 ms    pass
horizontal deep          653     1.53    1.41    2.65    4.95  p95 < 50 ms    pass
radial deep              614     1.63    1.62    2.04    3.29  p95 < 50 ms    pass
```

CI runs the same bench in the `frontend-test` job; its table is in the job log. The numbers above
are the local ones.

## Initial bundle

**Method.** `npm run build:stats` is the production build with `--stats-json`.
`scripts/check-bundle-budget.mjs` takes the scripts and stylesheets that `index.html` loads,
follows their static imports through the esbuild metafile (lazy chunks are not initial),
compresses every file with gzip level 9 and grades the initial JavaScript (main, which contains
the vendor code in this build, plus polyfills) against 350 kB; 1 kB = 1 000 bytes, as in the
Angular CLI. Brotli sizes and the initial CSS are reported next to it, and the largest parts of
`main` are listed. In CI the table is written to the job summary.

The Angular CLI can only budget raw sizes. `angular.json` therefore keeps two raw guards next to
the gzipped check: a warning at 450 kB raw initial (about 15 % above today, an early signal for an
eager import that belongs in a lazy route) and an error at 1.1 MB raw, which is roughly where
350 kB gzipped lands at this bundle's compression ratio. The component style budget is 8 kB
warning / 12 kB error (the largest component stylesheet, the map editor page, is 6.5 kB).

**What dominated the initial chunk.** Before Phase 6 `main` was 839.5 kB raw (initial total
851.4 kB raw, 121.8 kB estimated transfer). 679 kB of it were the generated WebSocket contract
validators (`src/app/core/ws/generated/validators.js`): `response-guards.ts`, which the
authentication code imports at start-up, also held the three guards built on those validators,
and the validator module's top-level statements keep it from being tree-shaken. Those guards now
live in `src/app/core/http/contract-guards.ts`, imported only by the maps and operations API
clients, so the validators load with the lazy map routes.

**Results** (local production build, 2026-11-29):

```
file                   raw kB  gzip kB  brotli kB
---------------------  ------  -------  ---------
polyfills-7RKI4BGK.js    0.53     0.35       0.31
main-P2TJFTKA.js       380.57   120.71     104.40
styles-4JDDKZFL.css     11.37     3.17       2.71
initial JS total       381.11   121.06     104.70
initial CSS total       11.37     3.17       2.71

budget: initial JS gzipped < 350 kB -> 121.06 kB: pass
```

By the esbuild metafile (bytes per source before the CLI's final optimization pass, so they
add up to more than the emitted file), `main` is now mostly framework code: `@angular/core`
225 kB, `@angular/router` 100 kB, `@angular/common` 50 kB, `rxjs` 26 kB,
`@angular/platform-browser` 16 kB; the largest application modules are `app.ts` (8 kB),
`api-error.ts` (7 kB) and `auth.store.ts` (7 kB).

## Frame time during pan/zoom

`frontend/e2e/fullstack/editor-frame-time.spec.ts` runs this measurement in the normal full-stack
suite, against `compose.test.yaml` and through the edge with the production CSP.

### Setup

- **Map:** 2 000 nodes (root, 8, 64, then 1 927 leaves), seeded through the operation API by six
  accounts, each staying inside its own rate limit.
- **Viewport:** 1280x800, opened at the editor's readable zoom (60 %). Culling and level of detail
  are on.
- **Layouts:** each run covers both, tree and radial.
- **Gesture, per layout:**
  1. Warm-up: a short pan.
  2. 4 s background drag pan: a sinusoid, one pointer move per round trip.
  3. 4 s wheel zoom around the centre: 12 notches out, then 12 in, between 0.6x and 0.1x, crossing
     the 0.35x level-of-detail switch.
- **Checks on the gesture:** the test asserts that more than 10 frames were drawn at level of
  detail, and that the zoomed-out frames drew more than 3x the nodes of the opening view.
- **Playwright's own trace is off for this spec.** Its DOM snapshots run script on the page's main
  thread and would be measured as frame work.

### Two metrics, both from one CDP `Tracing` session

1. **Main-thread work per frame (the CPU cost).**
   - A requestAnimationFrame loop marks every frame start with `performance.mark`.
   - Frame time = renderer main-thread busy time (the union of top-level `RunTask` slices) between
     two marks.
   - This includes input, the canvas rAF flush, change detection, style, layout and paint.
   - Gate: p95 <= 16 ms, the spec budget.
2. **Frame delivery.** This catches a raster, compositor or presentation bottleneck that
   main-thread work does not show.
   - Source: the compositor's per-vsync `PipelineReporter` state (presented, dropped, or no update
     needed). Chromium's own dropped-frame metric uses the same source.
   - Refresh period = the median interval of compositor `BeginFrame` ticks.
   - Delivered interval of a frame that had an update = one period plus one period for each frame
     dropped just before it.
   - Limits:
     - dropped ratio <= 20 % of the frames with an update;
     - p95 delivered interval <= 1.5 refresh periods;
     - at least 200 frames per layout (always enforced).
   - Why these thresholds: a 60 Hz run drops about 1 % and has a p95 of one period. A 30 fps
     pattern drops about 50 % and has a p95 of two periods. The limits sit between the two.
   - Where they fail the test: everywhere except GitHub-hosted runners, where they are measured
     and reported but not enforced (see "Frame delivery on hosted runners" below). The work
     budget is a hard gate on every runner.
   - Check against a real slowdown: with the CPU throttled 6x through CDP (one throwaway local
     run), the same gesture gave 36-38 % dropped and a p95 delivered interval of 33.3 ms, so all
     three gates would fail. Unthrottled it gave 0-1 % dropped and a p95 of 16.7 ms.

rAF intervals are reported too. They are quantised to the refresh period, and they only show when
the main thread itself is late.

### Canvas optimisation

The first CI run of this gate (46313064238) failed it: tree work p95 16.01 ms, 18 % dropped
frames. The trace showed five causes, all fixed in `frontend/src/app/features/map-editor/canvas/`:

1. Template pointer and wheel listeners marked the whole page for change detection on every
   event, which refreshed every check-always view, including the 2 000-item outline. Pointer move,
   up, cancel, leave and wheel are now native listeners.
2. Every visible node was re-checked on every frame because the transform was a template
   binding. A view effect now writes the transform to the `world` group and the grid pattern.
3. The SVG `<pattern>` grid was repainted and rasterised every frame (about 75 % of raster time).
   The on-screen dot grid is now an HTML layer that pans by its transform only; the SVG grid is
   used only for export.
4. The node set was culled again on every frame. Culling now keeps a pass while the view stays
   inside it (80 px slack), and a pan/zoom adds at most 32 newly culled nodes per frame. Tree edges
   are one `<path>` per parent and have `pointer-events: none`.
5. Garbage collection: 30-50 ms major-GC slices sat in the worst frames; fewer per-frame
   allocations (precomputed node state, a stable empty cursor list) address it.

Before and after, local headless Chromium with the CPU throttled 4x through CDP, the same gesture
as the spec (work per frame p50 / p95, ms):

| Version | Layout | Work at 1x | Work at 4x | Raster in pan phase at 4x | Overall CPU at 4x |
|---|---|---|---|---|---|
| before | tree | 2.0 / 2.9 | 7.5-10.0 / 10.9-14.9 | 2113 ms | 7.8 s |
| before | radial | 2.2 / 3.2 | 7.5-10.7 / 13.4-20.5 (up to 56 frames over 16 ms, 9 % dropped) | 2446 ms | 8.8 s |
| after | tree | 1.5 / 2.5 | 6.0-6.5 / 11.3-11.9 | 209 ms | 4.7 s |
| after | radial | 1.4 / 1.9 | 5.5 / 8.2-8.6 | 745 ms | 5.5 s |

Pan-phase p95 at 4x fell from 14.0 to 8.6 ms (tree) and from 12.7 to 7.1 ms (radial). The local
lab cannot reproduce the runner's raster contention, so the CI run above is the confirmation:
tree work p95 16.01 -> 13.17 ms, radial 13.57 -> 7.41 ms, dropped frames 18 % -> 10 % (tree) and
14 % -> 4 % (radial). The tree layout's remaining cost is in the zoom phase, where each frame
renders about 250 level-of-detail nodes.

### Results

| Run | Runner | Layout | Frames (rAF / with update) | Work p50 / p95 / max ms | Delivered p95 ms | Dropped | Result |
|---|---|---|---|---|---|---|---|
| local, 2026-11-29 | Windows 11 desktop, Playwright 1.65.1 Chromium headless | tree | 482 / 358 | 3.21 / 4.70 / 7.48 | 16.67 | 0 % | pass |
| local, 2026-11-29 | same | radial | 483 / 360 | 3.01 / 5.39 / 44.53 | 16.67 | 1 % (3) | pass |
| local, full suite run A | same | tree | 484 / 359 | 3.42 / 5.18 / 8.67 | 16.67 | 0 % | pass |
| local, full suite run A | same | radial | 484 / 362 | 3.49 / 6.71 / 17.92 | 16.67 | 1 % (3) | pass |
| local, full suite run B | same | tree | 485 / 359 | 3.90 / 5.58 / 10.12 | 16.67 | 0 % | pass |
| local, full suite run B | same | radial | 484 / 350 | 3.55 / 5.67 / 17.37 | 16.67 | 0 % | pass |
| CI run 46313064238, before the canvas optimisation | GitHub-hosted `ubuntu-latest` | tree | n/a | n/a / 16.01 / n/a | 33.33 | 18 % | fail |
| CI run 46313064238, before the canvas optimisation | same | radial | n/a | n/a / 13.57 / n/a | n/a | 14 % | pass |
| CI, PR #7 run 46320666784 | GitHub-hosted `ubuntu-latest` (ubuntu24 image 20261122.23) | tree | 468 / 328 | 4.72 / 13.17 / 21.66 | 16.67 | 10 % (38 of 366) | pass |
| CI, PR #7 run 46320666784 | same | radial | 480 / 575 | 3.25 / 7.41 / 19.36 | 16.67 | 4 % (23 of 598) | pass |

In run 46320666784 the tree layout had 8 frames over 16 ms of work and the radial layout 2. The
rAF interval was p50 / p95 / max 16.67 / 24.80 / 56.36 ms (tree) and 16.68 / 20.66 / 43.20 ms
(radial); the delivered interval was p50 / p95 / max 16.67 / 16.67 / 33.33 ms in both. Hosted
runners are software-rendered and noisy, so frame timing there varies from run to run: the
earlier run 46313064238 missed the frame-time gate, and the numbers above are one passing run, not
a guarantee.

### Frame delivery on hosted runners

The delivery checks fail the test on local machines and self-hosted runners, and are measured and
reported, but do not fail it, on GitHub-hosted runners (`RUNNER_ENVIRONMENT=github-hosted`). The
logic is in `frontend/e2e/fullstack/support/frame-gates.ts`. `E2E_FRAME_DELIVERY=enforce` or
`report` overrides the choice. The limits are the same in both modes (20 % dropped, p95 delivered
interval 1.5 periods), and the job summary has a gate table that marks each one `pass`, `FAIL` or
`over the limit (reported only)`. A delivery value over its limit on a hosted runner also adds a
`warning` annotation to the test and a `::warning` line to the job log. Main-thread work per frame
(p95 <= 16 ms), the frame count and the level-of-detail checks fail the test on every runner.

Every measurement of the gate so far (dropped = dropped share of frames with an update):

| Run | Code | Layout | Work p95 ms | Delivered p95 ms | Dropped | Old gate |
|---|---|---|---|---|---|---|
| local 1, 2026-11-30, Windows 11 desktop, headless | after | tree | 2.87 | 16.67 | 0 % (0 of 339) | pass |
| local 1 | after | radial | 2.24 | 16.67 | 0 % (0 of 339) | pass |
| local 2 | after | tree | 3.78 | 16.67 | 0 % (0 of 359) | pass |
| local 2 | after | radial | 2.28 | 16.67 | 0 % (0 of 361) | pass |
| local 3 | after | tree | 3.42 | 16.67 | 0 % (0 of 351) | pass |
| local 3 | after | radial | 2.43 | 16.67 | 0 % (0 of 361) | pass |
| local 4, report mode forced | after | tree / radial | 2.99 / 2.06 | 16.67 / 16.67 | 0 % / 0 % | pass |
| local, 2026-11-29 (three runs, table below) | after | tree / radial | 4.70-5.58 / 5.39-6.71 | 16.67 | 0-1 % | pass |
| hosted 46313064238 (PR) | before | tree | **16.01** | 33.33 | 18 % (86 of 479) | fail (work) |
| hosted 46313064238 (PR) | before | radial | 13.57 | 16.67 | 14 % (73 of 504) | pass |
| hosted 46320666784 (PR) | after | tree | 13.17 | 16.67 | 10 % (38 of 366) | pass |
| hosted 46320666784 (PR) | after | radial | 7.41 | 16.67 | 4 % (23 of 598) | pass |
| hosted 46321513727 (PR) | after | tree | 8.38 | 16.67 | 3 % (10 of 393) | pass |
| hosted 46321513727 (PR) | after | radial | 7.76 | 16.67 | 7 % (34 of 511) | pass |
| hosted 46322284555 attempt 1 (main) | after | tree | 14.24 | 33.33 | **24 %** (111 of 454) | fail (dropped) |
| hosted 46322284555 attempt 1 (main) | after | radial | 10.93 | **33.33** | **23 %** (116 of 506) | would fail (dropped, delivered p95) |
| hosted 46322284555 attempt 2 (main) | after | tree | 9.23 | 16.67 | 2 % (7 of 365) | pass |
| hosted 46322284555 attempt 2 (main) | after | radial | 10.01 | **33.33** | 12 % (55 of 456) | fail (delivered p95) |

Why the delivery checks are reported on hosted runners instead of taking a median of runs:

- **The noise comes from the runner, not from our code.** The same commit gave 3 %, 10 %, 24 %
  and 2-12 % dropped frames on four hosted runs. Each run tripped a different delivery check
  (tree dropped ratio, then radial delivered p95), while work p95 stayed at 7.4-14.2 ms.
  Locally, seven runs dropped 0-1 % with a delivered p95 of exactly one period.
- **A median of runs would not help, because a bad runner stays bad for the whole job.** On
  attempt 1 both layouts, measured about 10 s apart, dropped 23-24 %. Three repeats on that
  runner would very likely all have been over 20 %, and they would add about 50 s to the suite.
- **On hosted runners the metric cannot tell a regression from noise.** The pre-optimisation
  code, a real regression, dropped 18 % and 14 %. That is inside the 2-24 % range of the
  optimised code. The work gate caught that regression (16.01 ms), not the delivery gate.
- **The failing hosted traces wait off the main thread.** In the attempt 1 trace (tree layout)
  the renderer main thread was busy 34 % of the gesture. The viz compositor thread was busy
  48 % and the raster workers 20 %. In the pre-optimisation trace those were 43 %, 16 % and
  38 %. Hosted runners composite in software on shared vCPUs, so the compositor's share depends
  on the neighbours.
  - Follow-up, not gated: the compositor's share roughly tripled after the HTML dot-grid layer.
    That is worth a look if delivery on hosted runners matters later.
- **A wider hosted-only limit was rejected.** No hosted limit separates the observed noise (up
  to 24 %) from the 36-38 % of a local 6x CPU throttle with a margin worth trusting.

The CI job writes the same table to its job summary (`GITHUB_STEP_SUMMARY`). The JSON is attached
to the HTML report, and the gzipped traces are kept in `frontend/test-results/fullstack/` (uploaded
when the job fails). At the 0.1x minimum zoom, culling keeps at most about 255 nodes drawn: the
tree layout of this map is about 50 000 world units tall.
