import { describe, expect, it } from 'vitest';

import type { Rect } from '../layout/layout-tree';
import { covers, cull, expand, intersects } from './culling';
import { viewportRect } from './viewport';

const area: Rect = { x: 0, y: 0, w: 100, h: 100 };

describe('culling', () => {
  it('includes intersecting, containing and boundary-touching rectangles', () => {
    for (const rect of [
      { x: 50, y: 50, w: 20, h: 20 },
      { x: -50, y: -50, w: 200, h: 200 },
      { x: 100, y: 100, w: 0, h: 0 },
      { x: -10, y: 20, w: 10, h: 20 },
    ]) {
      expect(intersects(rect, area)).toBe(true);
      expect(intersects(area, rect)).toBe(true);
    }
    expect(intersects({ x: 101, y: 0, w: 1, h: 1 }, area)).toBe(false);
    expect(intersects({ x: 0, y: -2, w: 1, h: 1 }, area)).toBe(false);
  });

  it('culls nodes with an inclusive world-space margin in input order', () => {
    const nodes = new Map<string, Rect>([
      ['inside', { x: 10, y: 10, w: 20, h: 20 }],
      ['margin', { x: 110, y: 0, w: 10, h: 10 }],
      ['outside', { x: 111, y: 0, w: 10, h: 10 }],
    ]);
    expect(cull(nodes, [], area, 10, 1)).toEqual({
      nodeIds: ['inside', 'margin'],
      edgeIds: [],
      showText: true,
    });
    expect(cull(nodes, [], area, 0, 1).nodeIds).toEqual(['inside']);
    expect(nodes.size).toBe(3);
  });

  it('keeps crossing edges even when both endpoints are outside', () => {
    const nodes = new Map<string, Rect>([
      ['left', { x: -100, y: 40, w: 20, h: 20 }],
      ['right', { x: 200, y: 40, w: 20, h: 20 }],
    ]);
    const edges = [
      { id: 'crossing', bounds: { x: -80, y: 50, w: 280, h: 0 } },
      { id: 'curve', bounds: { x: 50, y: -200, w: 200, h: 250 } },
      { id: 'outside', bounds: { x: -80, y: -50, w: 280, h: 20 } },
    ];
    expect(cull(nodes, edges, area, 0, 1)).toEqual({
      nodeIds: [],
      edgeIds: ['crossing', 'curve'],
      showText: true,
    });
  });

  it('shows text at exactly the 0.35 zoom threshold', () => {
    for (const k of [0.1, 0.349999, 0.35, 1, 4]) {
      expect(cull(new Map(), [], area, 0, k).showText).toBe(k >= 0.35);
    }
  });

  it('accepts transformed world bounds from viewport math', () => {
    const nodes = new Map<string, Rect>([
      ['visible', { x: 210, y: -90, w: 10, h: 10 }],
      ['hidden', { x: 0, y: 0, w: 10, h: 10 }],
    ]);
    const world = viewportRect({ x: -100, y: 50, k: 0.5 }, { width: 100, height: 100 });
    expect(cull(nodes, [], world, 0, 0.5).nodeIds).toEqual(['visible']);
  });

  it('keeps an earlier pass while the viewport stays inside it with slack to spare', () => {
    const pass = expand(area, 50);
    expect(pass).toEqual({ x: -50, y: -50, w: 200, h: 200 });
    expect(covers(pass, area, 50)).toBe(true);
    expect(covers(pass, { ...area, x: 20 }, 30)).toBe(true);
    // Moved too far: less than the slack is left on the right.
    expect(covers(pass, { ...area, x: 21 }, 30)).toBe(false);
    expect(covers(pass, { ...area, y: -21 }, 30)).toBe(false);
    // Zoomed out: the viewport outgrew the pass.
    expect(covers(pass, { x: -60, y: 0, w: 300, h: 100 }, 0)).toBe(false);
    // Zoomed in far: the pass is much larger than a fresh one would be.
    expect(covers(pass, { x: 40, y: 40, w: 10, h: 10 }, 5, { width: 150, height: 150 })).toBe(
      false,
    );
    expect(covers(pass, { x: 40, y: 40, w: 10, h: 10 }, 5, { width: 200, height: 200 })).toBe(true);
  });

  it('rejects invalid margins and scales', () => {
    expect(() => cull(new Map(), [], area, -1, 1)).toThrow();
    expect(() => cull(new Map(), [], area, Infinity, 1)).toThrow();
    expect(() => cull(new Map(), [], area, 0, NaN)).toThrow();
  });
});
