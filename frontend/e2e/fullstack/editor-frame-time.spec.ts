import { gzipSync } from 'node:zlib';
import { appendFile, writeFile } from 'node:fs/promises';

import { type Page, test as plain } from '@playwright/test';

import { disposeAll } from './support/api';
import { openEditor, waitUntilSaved } from './support/editor';
import { expect, test } from './support/fixtures';
import { type DeliveryCheck, deliveryChecks, deliveryMode } from './support/frame-gates';
import { type FrameReport, FrameTrace, type SceneSamples, analyseFrames } from './support/frames';
import { seedLargeMap } from './support/large-map';

/**
 * Spec 8: frame time during pan and zoom of a 2 000-node map, with culling and level of detail
 * on (the editor's defaults), measured from a Chromium performance trace (see support/frames.ts).
 */

const NODES = 2_000;
/** Each phase of the scripted gesture runs this long. */
const PHASE_MS = 4_000;
/** The spec budget for the p95 of the per-frame main-thread work. */
const BUDGET_MS = 16;
/**
 * Frame delivery limits and where they are enforced: support/frame-gates.ts. An on-time 60 Hz run
 * drops ~1-2 % of the frames that have an update and has a p95 delivered interval of one refresh
 * period; a 30 fps regression drops ~50 % and has a p95 of two periods. The limits sit between
 * the two: at most 20 % dropped, p95 delivered interval at most 1.5 refresh periods.
 */
const DELIVERY = deliveryMode(process.env);
/** Frames per layout; two 4 s phases give about 480 rAF frames and 350-480 with an update. */
const MIN_FRAMES = 200;

test.describe.configure({ timeout: 240_000 });
// Playwright's own trace snapshots the DOM around every action, which runs script on the page's
// main thread and would be measured as frame work; the performance trace below replaces it.
test.use({ trace: 'off' });

/** A point on the canvas background (not on a node or a fold toggle), in page coordinates. */
async function backgroundPoint(page: Page): Promise<{ x: number; y: number }> {
  const point = await page.locator('app-map-canvas svg.surface').evaluate((svg) => {
    const box = svg.getBoundingClientRect();
    for (let row = 1; row < 12; row += 1) {
      for (let column = 1; column < 12; column += 1) {
        const x = box.left + (box.width * column) / 12;
        const y = box.top + (box.height * row) / 12;
        const hit = document.elementFromPoint(x, y);
        if (hit !== null && svg.contains(hit) && hit.closest('[data-node-id]') === null) {
          return { x, y };
        }
      }
    }
    return null;
  });
  if (point === null) {
    throw new Error('No empty spot on the canvas');
  }
  return point;
}

function transformOf(page: Page): Promise<string | null> {
  return page.locator('app-map-canvas g.world').getAttribute('transform');
}

/** Drags the background back and forth for `ms` (pan), one pointer move per round trip. */
async function pan(page: Page, ms: number): Promise<void> {
  const start = await backgroundPoint(page);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  const began = Date.now();
  while (Date.now() - began < ms) {
    const phase = ((Date.now() - began) / 1000) * Math.PI;
    await page.mouse.move(start.x + Math.sin(phase) * 220, start.y + Math.sin(phase * 0.7) * 120);
  }
  await page.mouse.up();
}

/** Wheel zoom out and back in around the canvas centre for `ms`, through the 0.35x LOD switch. */
async function zoom(page: Page, ms: number): Promise<void> {
  const box = await page.locator('app-map-canvas svg.surface').boundingBox();
  if (!box) {
    throw new Error('The canvas has no box');
  }
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const began = Date.now();
  let step = 0;
  while (Date.now() - began < ms) {
    // 12 notches out, then 12 back in: from the opening zoom down past 0.35x and back.
    const out = Math.floor(step / 12) % 2 === 0;
    await page.mouse.wheel(0, out ? 100 : -100);
    step += 1;
  }
}

interface LayoutRun {
  layout: 'horizontal' | 'radial';
  drawnAtOpen: number;
  scene: SceneSamples;
  report: FrameReport;
}

const LAYOUT_BUTTONS = { horizontal: 'Tree layout', radial: 'Radial layout' } as const;

/** Switches the map layout (if needed), then measures the scripted gesture on it. */
async function measure(
  page: Page,
  layout: LayoutRun['layout'],
): Promise<{
  run: LayoutRun;
  events: unknown[];
}> {
  const button = page.getByRole('button', { name: LAYOUT_BUTTONS[layout] });
  if ((await button.getAttribute('aria-pressed')) !== 'true') {
    await button.click();
  }
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await waitUntilSaved(page);
  // The page fits the new layout at a readable zoom; culling on draws only part of the map.
  await expect(page.locator('app-map-canvas')).not.toHaveAttribute('data-exporting', '');
  await expect(page.locator('.zoom-value')).toHaveText('60%');
  const drawnAtOpen = await page.locator('g.node[data-node-id]').count();
  expect(drawnAtOpen).toBeGreaterThan(0);
  expect(drawnAtOpen).toBeLessThan(NODES);

  // Warm up once (event paths, glyph caches) with a short pan near the opening view.
  const before = await transformOf(page);
  await pan(page, 500);
  await expect.poll(() => transformOf(page)).not.toBe(before);

  const trace = new FrameTrace(page);
  await trace.start();
  await pan(page, PHASE_MS);
  await zoom(page, PHASE_MS);
  const { events, scene } = await trace.stop();
  return { run: { layout, drawnAtOpen, scene, report: analyseFrames(events) }, events };
}

interface GateRow {
  layout: LayoutRun['layout'];
  check: DeliveryCheck;
  enforced: boolean;
}

/** Every gate of every layout: the work budget is always enforced, delivery per `DELIVERY`. */
function gateRows(runs: readonly LayoutRun[]): GateRow[] {
  return runs.flatMap(({ layout, report }) => [
    {
      layout,
      enforced: true,
      check: {
        metric: 'p95 main-thread work per frame (ms)',
        value: report.work.p95,
        limit: BUDGET_MS,
        passed: report.work.p95 <= BUDGET_MS,
      },
    },
    ...deliveryChecks(report.delivery).map((check) => ({
      layout,
      check,
      enforced: DELIVERY === 'enforce',
    })),
  ]);
}

function verdict({ check, enforced }: GateRow): string {
  if (check.passed) {
    return 'pass';
  }
  return enforced ? 'FAIL' : 'over the limit (reported only)';
}

function summaryRows(runs: readonly LayoutRun[], gates: readonly GateRow[]): string {
  const rows = runs.flatMap(({ layout, report, scene }) => [
    `| ${layout} | main-thread work per frame | ${String(report.work.count)} | ${String(report.work.p50)} | ${String(report.work.p95)} | ${String(report.work.max)} | ${String(report.overBudget)} over 16 ms |`,
    `| ${layout} | rAF interval | ${String(report.interval.count)} | ${String(report.interval.p50)} | ${String(report.interval.p95)} | ${String(report.interval.max)} | ${String(report.droppedIntervals)} over 1.5 periods; ${String(scene.minDrawn)}-${String(scene.maxDrawn)} nodes drawn |`,
    `| ${layout} | delivered interval | ${String(report.delivery.interval.count)} | ${String(report.delivery.interval.p50)} | ${String(report.delivery.interval.p95)} | ${String(report.delivery.interval.max)} | ${String(report.delivery.dropped)} of ${String(report.delivery.frames)} dropped (${String(Math.round(report.delivery.droppedRatio * 1000) / 10)} %), refresh ${String(report.delivery.refreshMs)} ms |`,
  ]);
  const deliveryNote =
    DELIVERY === 'enforce'
      ? 'enforced'
      : 'reported, not enforced (GitHub-hosted runner; see docs/performance.md, "Frame delivery on hosted runners")';
  return [
    `### Frame time during pan/zoom, ${String(NODES)} nodes (headless Chromium, budget p95 <= ${String(BUDGET_MS)} ms)`,
    '',
    '| Layout | Metric | frames | p50 ms | p95 ms | max ms | notes |',
    '|---|---|---|---|---|---|---|',
    ...rows,
    '',
    `Main-thread work gate: enforced. Frame delivery gates: ${deliveryNote}.`,
    '',
    '| Layout | Gate | value | limit | result |',
    '|---|---|---|---|---|',
    ...gates.map(
      (gate) =>
        `| ${gate.layout} | ${gate.check.metric} | ${String(gate.check.value)} | ${String(gate.check.limit)} | ${verdict(gate)} |`,
    ),
    '',
  ].join('\n');
}

plain.describe('frame delivery gate mode', () => {
  plain('is enforced by default, on self-hosted runners and when forced', () => {
    expect(deliveryMode({})).toBe('enforce');
    expect(deliveryMode({ CI: 'true', RUNNER_ENVIRONMENT: 'self-hosted' })).toBe('enforce');
    expect(
      deliveryMode({ RUNNER_ENVIRONMENT: 'github-hosted', E2E_FRAME_DELIVERY: 'enforce' }),
    ).toBe('enforce');
  });

  plain('is reported on GitHub-hosted runners and when asked for', () => {
    expect(deliveryMode({ CI: 'true', RUNNER_ENVIRONMENT: 'github-hosted' })).toBe('report');
    expect(deliveryMode({ E2E_FRAME_DELIVERY: 'report' })).toBe('report');
  });

  plain('rejects an unknown override', () => {
    expect(() => deliveryMode({ E2E_FRAME_DELIVERY: 'off' })).toThrow(/E2E_FRAME_DELIVERY/);
  });

  plain('compares both delivery metrics with their limits', () => {
    const checks = deliveryChecks({
      droppedRatio: 0.24,
      interval: { p95: 33.33 },
      refreshMs: 16.67,
    });
    expect(checks).toEqual([
      { metric: 'dropped-frame ratio', value: 0.24, limit: 0.2, passed: false },
      { metric: 'p95 delivered interval (ms)', value: 33.33, limit: 25.01, passed: false },
    ]);
    expect(
      deliveryChecks({ droppedRatio: 0.03, interval: { p95: 16.67 }, refreshMs: 16.67 }).every(
        (check) => check.passed,
      ),
    ).toBe(true);
  });
});

test('pan and zoom of a 2 000-node map stay within the frame budget', async ({
  page,
  mailbox,
  address,
}, testInfo) => {
  const large = await seedLargeMap(mailbox, address, NODES);
  await page.setViewportSize({ width: 1280, height: 800 });
  await openEditor(page, large.owner.account, large.slug, large.map.id, large.title);

  const runs: LayoutRun[] = [];
  for (const layout of ['horizontal', 'radial'] as const) {
    const { run, events } = await measure(page, layout);
    runs.push(run);
    await writeFile(
      testInfo.outputPath(`frame-trace-${layout}.json.gz`),
      gzipSync(JSON.stringify({ traceEvents: events })),
    );
  }

  await testInfo.attach('frame-time.json', {
    body: JSON.stringify({ nodes: NODES, phaseMs: PHASE_MS, runs }, null, 2),
    contentType: 'application/json',
  });
  const gates = gateRows(runs);
  const table = summaryRows(runs, gates);
  console.log(table);
  // On GitHub Actions the numbers also go to the job summary.
  const jobSummary = process.env['GITHUB_STEP_SUMMARY'];
  if (jobSummary) {
    await appendFile(jobSummary, `${table}\n`);
  }
  for (const gate of gates.filter(({ check, enforced }) => !check.passed && !enforced)) {
    const message = `${gate.layout}: ${gate.check.metric} ${String(gate.check.value)} is over the limit ${String(gate.check.limit)} (reported only on this runner)`;
    testInfo.annotations.push({ type: 'warning', description: message });
    if (process.env['GITHUB_ACTIONS'] === 'true') {
      console.log(`::warning title=Frame delivery::${message}`);
    }
  }

  for (const { layout, report, scene, drawnAtOpen } of runs) {
    // The gesture went through both regimes: culled close-ups and zoomed-out level of detail
    // with several times more of the map on screen.
    expect(scene.lodFrames, `${layout}: frames drawn with level of detail`).toBeGreaterThan(10);
    expect(scene.maxDrawn, `${layout}: most nodes drawn in one frame`).toBeGreaterThan(
      drawnAtOpen * 3,
    );
    expect(report.work.count, `${layout}: frames measured`).toBeGreaterThanOrEqual(MIN_FRAMES);
    expect(report.delivery.frames, `${layout}: frames with an update`).toBeGreaterThanOrEqual(
      MIN_FRAMES,
    );
  }
  // CPU: main-thread work per frame within the spec budget, on every runner. Delivery: frames
  // actually presented at the refresh rate (catches raster, compositor or presentation
  // bottlenecks that main-thread work does not show), enforced unless DELIVERY is 'report'.
  for (const { layout, check } of gates.filter(({ enforced }) => enforced)) {
    expect(check.value, `${layout}: ${check.metric}`).toBeLessThanOrEqual(check.limit);
  }
  await disposeAll(large.owner, ...large.seeders.slice(1));
});
