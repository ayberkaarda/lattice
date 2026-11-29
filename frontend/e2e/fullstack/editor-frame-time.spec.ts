import { gzipSync } from 'node:zlib';
import { appendFile, writeFile } from 'node:fs/promises';

import { type Page } from '@playwright/test';

import { disposeAll } from './support/api';
import { openEditor, waitUntilSaved } from './support/editor';
import { expect, test } from './support/fixtures';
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
 * Frame delivery gates (see support/frames.ts). An on-time 60 Hz run drops ~1-2 % of the frames
 * that have an update and has a p95 delivered interval of one refresh period; a 30 fps regression
 * drops ~50 % and has a p95 of two periods. The limits sit between the two with room for a noisy
 * shared CI runner: at most 20 % dropped, p95 delivered interval at most 1.5 refresh periods.
 */
const MAX_DROPPED_RATIO = 0.2;
const MAX_DELIVERED_P95_PERIODS = 1.5;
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

function summaryRows(runs: readonly LayoutRun[]): string {
  const rows = runs.flatMap(({ layout, report, scene }) => [
    `| ${layout} | main-thread work per frame | ${String(report.work.count)} | ${String(report.work.p50)} | ${String(report.work.p95)} | ${String(report.work.max)} | ${String(report.overBudget)} over 16 ms |`,
    `| ${layout} | rAF interval | ${String(report.interval.count)} | ${String(report.interval.p50)} | ${String(report.interval.p95)} | ${String(report.interval.max)} | ${String(report.droppedIntervals)} over 1.5 periods; ${String(scene.minDrawn)}-${String(scene.maxDrawn)} nodes drawn |`,
    `| ${layout} | delivered interval | ${String(report.delivery.interval.count)} | ${String(report.delivery.interval.p50)} | ${String(report.delivery.interval.p95)} | ${String(report.delivery.interval.max)} | ${String(report.delivery.dropped)} of ${String(report.delivery.frames)} dropped (${String(Math.round(report.delivery.droppedRatio * 1000) / 10)} %), refresh ${String(report.delivery.refreshMs)} ms |`,
  ]);
  return [
    `### Frame time during pan/zoom, ${String(NODES)} nodes (headless Chromium, budget p95 <= ${String(BUDGET_MS)} ms)`,
    '',
    '| Layout | Metric | frames | p50 ms | p95 ms | max ms | notes |',
    '|---|---|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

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
  const table = summaryRows(runs);
  console.log(table);
  // On GitHub Actions the numbers also go to the job summary.
  const jobSummary = process.env['GITHUB_STEP_SUMMARY'];
  if (jobSummary) {
    await appendFile(jobSummary, `${table}\n`);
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
    // CPU: main-thread work per frame within the spec budget.
    expect(report.work.p95, `${layout}: p95 main-thread work per frame (ms)`).toBeLessThanOrEqual(
      BUDGET_MS,
    );
    // Delivery: frames actually presented at the refresh rate (catches raster, compositor or
    // presentation bottlenecks that main-thread work does not show).
    expect(report.delivery.droppedRatio, `${layout}: dropped-frame ratio`).toBeLessThanOrEqual(
      MAX_DROPPED_RATIO,
    );
    expect(
      report.delivery.interval.p95,
      `${layout}: p95 delivered interval (ms)`,
    ).toBeLessThanOrEqual(report.delivery.refreshMs * MAX_DELIVERED_P95_PERIODS);
  }
  await disposeAll(large.owner, ...large.seeders.slice(1));
});
