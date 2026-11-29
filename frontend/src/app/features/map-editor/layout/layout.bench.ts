import { describe, test } from 'vitest';

import { horizontalLayout } from './horizontal';
import type { LayoutNode, LayoutTree, TextMeasurer } from './layout-tree';
import { radialLayout } from './radial';

function workload(kind: 'balanced' | 'wide' | 'deep'): LayoutTree {
  const nodes = new Map<string, LayoutNode>();
  const parents = new Int32Array(5000);
  const children: string[][] = Array.from({ length: 5000 }, () => []);
  for (let i = 1; i < 5000; i++) {
    // The deep workload respects the server's 256-level limit.
    const parent =
      kind === 'wide' ? 0 : kind === 'deep' ? Math.max(0, i - 20) : Math.floor((i - 1) / 4);
    parents[i] = parent;
    children[parent]?.push(String(i));
  }
  for (let i = 0; i < 5000; i++) {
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

describe('5000-node layout; target below 50 ms per invocation', () => {
  for (const kind of ['balanced', 'wide', 'deep'] as const) {
    const tree = workload(kind);
    test(`horizontal ${kind}`, async ({ bench }) => {
      await bench(`horizontal ${kind}`, () => horizontalLayout(tree, measure)).run();
    });
    test(`radial ${kind}`, async ({ bench }) => {
      await bench(`radial ${kind}`, () => radialLayout(tree, measure)).run();
    });
  }
});
