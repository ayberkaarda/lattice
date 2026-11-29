import { afterAll, describe, expect, test } from 'vitest';

import { horizontalLayout } from './horizontal';
import type { LayoutNode, LayoutTree, TextMeasurer } from './layout-tree';
import { radialLayout } from './radial';

/**
 * Performance budget (spec section 8): laying out 5 000 nodes takes less than 50 ms. Every
 * workload is graded on the 95th percentile (nearest rank) of its per-invocation samples, so
 * single outliers such as a garbage collection pause are reported (max) but do not fail.
 */
const NODES = 5000;
const BUDGET_MS = 50;
const PERCENTILE = 95;
// At least this many timed invocations per workload, for at least this long (after warm-up).
const MIN_SAMPLES = 50;
const MIN_TIME_MS = 1000;

type Kind = 'balanced' | 'wide' | 'deep';

function workload(kind: Kind): LayoutTree {
  const nodes = new Map<string, LayoutNode>();
  const parents = new Int32Array(NODES);
  const children: string[][] = Array.from({ length: NODES }, () => []);
  for (let i = 1; i < NODES; i++) {
    // The deep workload respects the server's 256-level limit.
    const parent =
      kind === 'wide' ? 0 : kind === 'deep' ? Math.max(0, i - 20) : Math.floor((i - 1) / 4);
    parents[i] = parent;
    children[parent]?.push(String(i));
  }
  for (let i = 0; i < NODES; i++) {
    const id = String(i);
    nodes.set(id, {
      id,
      parentId: i === 0 ? null : String(parents[i] ?? 0),
      children: children[i] ?? [],
      text: `Topic ${id}`,
      style: {},
    });
  }
  return { rootId: '0', nodes };
}

// Reuse immutable measurement data so the timings isolate layout computation.
const box = { width: 120, height: 40, lines: ['Topic'] } as const;
const measure: TextMeasurer = () => box;

/** Nearest-rank percentile of ascending `sorted` samples. */
function percentile(sorted: readonly number[], pct: number): number {
  const rank = Math.max(1, Math.ceil((pct / 100) * sorted.length));
  return sorted[rank - 1] ?? Number.NaN;
}

interface Row {
  readonly workload: string;
  readonly samples: number;
  readonly mean: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
}

const rows: Row[] = [];

function table(): string {
  const header = [
    'workload',
    'samples',
    'mean ms',
    'p50 ms',
    'p95 ms',
    'max ms',
    'budget',
    'result',
  ];
  const cells = rows.map((row) => [
    row.workload,
    String(row.samples),
    row.mean.toFixed(2),
    row.p50.toFixed(2),
    row.p95.toFixed(2),
    row.max.toFixed(2),
    `p${String(PERCENTILE)} < ${String(BUDGET_MS)} ms`,
    row.p95 < BUDGET_MS ? 'pass' : 'FAIL',
  ]);
  const widths = header.map((_, i) =>
    Math.max(...[header, ...cells].map((line) => line[i]?.length ?? 0)),
  );
  const render = (line: readonly string[]): string =>
    line
      .map((cell, i) => (i === 0 ? cell.padEnd(widths[i] ?? 0) : cell.padStart(widths[i] ?? 0)))
      .join('  ');
  return [
    `Layout of ${String(NODES)} nodes (injected measurer, plain Node, nearest-rank percentiles)`,
    render(header),
    widths.map((width) => '-'.repeat(width)).join('  '),
    ...cells.map(render),
  ].join('\n');
}

afterAll(() => {
  console.log(table());
});

describe(`${String(NODES)}-node layout; budget p${String(PERCENTILE)} below ${String(BUDGET_MS)} ms per invocation`, () => {
  const layouts = { horizontal: horizontalLayout, radial: radialLayout } as const;
  for (const kind of ['balanced', 'wide', 'deep'] as const) {
    const tree = workload(kind);
    for (const [name, layout] of Object.entries(layouts)) {
      const label = `${name} ${kind}`;
      test(label, async ({ bench }) => {
        const result = await bench(label, () => layout(tree, measure)).run({
          iterations: MIN_SAMPLES,
          time: MIN_TIME_MS,
          retainSamples: true,
        });
        const samples = [...(result.latency.samples ?? [])].sort((a, b) => a - b);
        expect(samples.length).toBeGreaterThanOrEqual(MIN_SAMPLES);
        const row: Row = {
          workload: label,
          samples: samples.length,
          mean: result.latency.mean,
          p50: percentile(samples, 50),
          p95: percentile(samples, PERCENTILE),
          max: samples[samples.length - 1] ?? Number.NaN,
        };
        rows.push(row);
        expect(row.p95, `${label}: p${String(PERCENTILE)} in ms`).toBeLessThan(BUDGET_MS);
      });
    }
  }
});
