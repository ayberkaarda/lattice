import { describe, expect, it } from 'vitest';

import {
  centerOn,
  clampZoom,
  fitToContent,
  pan,
  screenToWorld,
  viewportRect,
  worldToScreen,
  zoomAt,
} from './viewport';

describe('viewport transforms', () => {
  it('converts world and screen coordinates in both directions', () => {
    const viewport = { x: -40, y: 60, k: 2 };
    const world = { x: 100, y: -20 };
    expect(worldToScreen(viewport, world)).toEqual({ x: 160, y: 20 });
    expect(screenToWorld(viewport, { x: 160, y: 20 })).toEqual(world);
    expect(worldToScreen(viewport, screenToWorld(viewport, world))).toEqual(world);
  });

  it('pans in screen pixels without mutating the viewport', () => {
    const viewport = Object.freeze({ x: 20, y: -10, k: 0.5 });
    expect(pan(viewport, { x: 15, y: -30 })).toEqual({ x: 35, y: -40, k: 0.5 });
    expect(viewport).toEqual({ x: 20, y: -10, k: 0.5 });
  });

  it('zooms around the cursor and preserves its world coordinate', () => {
    const viewport = Object.freeze({ x: 10, y: 20, k: 1 });
    const cursor = { x: 110, y: 70 };
    const next = zoomAt(viewport, cursor, 2);
    expect(next).toEqual({ x: -90, y: -30, k: 2 });
    expect(screenToWorld(next, cursor)).toEqual(screenToWorld(viewport, cursor));
  });

  it('preserves the cursor anchor at both scale clamps', () => {
    const viewport = { x: 20, y: -40, k: 2 };
    const cursor = { x: 120, y: 60 };
    for (const [factor, k] of [
      [100, 4],
      [0.001, 0.1],
    ] as const) {
      const next = zoomAt(viewport, cursor, factor);
      expect(next.k).toBe(k);
      expect(screenToWorld(next, cursor)).toEqual({ x: 50, y: 50 });
    }
    expect(clampZoom(0)).toBe(0.1);
    expect(clampZoom(10)).toBe(4);
    expect(clampZoom(0.35)).toBe(0.35);
  });

  it('fits translated content with screen-space padding', () => {
    const bounds = { x: 100, y: -50, w: 400, h: 200 };
    const size = { width: 1000, height: 600 };
    const viewport = fitToContent(bounds, size, 100);
    expect(viewport).toEqual({ x: -100, y: 200, k: 2 });
    expect(worldToScreen(viewport, bounds)).toEqual({ x: 100, y: 100 });
    expect(worldToScreen(viewport, { x: 500, y: 150 })).toEqual({ x: 900, y: 500 });
  });

  it('uses the height constraint and clamps extremely large or small content', () => {
    const size = { width: 800, height: 600 };
    expect(fitToContent({ x: 0, y: 0, w: 100, h: 1000 }, size, 0)).toEqual({
      x: 370,
      y: 0,
      k: 0.6,
    });
    expect(fitToContent({ x: 0, y: 0, w: 1, h: 1 }, size).k).toBe(4);
    expect(fitToContent({ x: 0, y: 0, w: 100000, h: 100000 }, size).k).toBe(0.1);
  });

  it('handles empty, point and line bounds without non-finite results', () => {
    const size = { width: 800, height: 600 };
    expect(fitToContent(null, size)).toEqual({ x: 400, y: 300, k: 1 });
    expect(fitToContent({ x: 10, y: -10, w: 0, h: 0 }, size)).toEqual({
      x: 360,
      y: 340,
      k: 4,
    });
    expect(fitToContent({ x: 0, y: 0, w: 0, h: 1000 }, size, 0).k).toBe(0.6);
    expect(fitToContent({ x: 0, y: 0, w: 1000, h: 0 }, size, 0).k).toBe(0.8);
  });

  it('centers a rectangle while preserving a valid zoom', () => {
    const viewport = { x: -999, y: 999, k: 0.5 };
    expect(
      centerOn(viewport, { x: 100, y: 200, w: 40, h: 80 }, { width: 800, height: 600 }),
    ).toEqual({ x: 340, y: 180, k: 0.5 });
  });

  it('derives world bounds for culling', () => {
    expect(viewportRect({ x: -100, y: 50, k: 0.5 }, { width: 800, height: 600 })).toEqual({
      x: 200,
      y: -100,
      w: 1600,
      h: 1200,
    });
  });

  it('rejects invalid scales, sizes, padding and dimensions', () => {
    const size = { width: 800, height: 600 };
    const viewport = { x: 0, y: 0, k: 1 };
    expect(() => screenToWorld({ ...viewport, k: 0 }, { x: 0, y: 0 })).toThrow();
    expect(() => zoomAt(viewport, { x: 0, y: 0 }, -1)).toThrow();
    expect(() => clampZoom(NaN)).toThrow();
    expect(() => fitToContent(null, { width: 0, height: 600 })).toThrow();
    expect(() => fitToContent(null, size, 300)).toThrow();
    expect(() => fitToContent(null, size, -1)).toThrow();
    expect(() => fitToContent({ x: 0, y: 0, w: -1, h: 1 }, size)).toThrow();
  });
});
