import type { Rect } from '../layout/layout-tree';

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

/** Screen = world * k + translation, in viewport-local CSS pixels. */
export interface Viewport extends Point {
  readonly k: number;
}

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 4;

function finite(value: number): number {
  if (!Number.isFinite(value)) throw new RangeError('Expected a finite coordinate.');
  return value;
}

function positive(value: number): number {
  if (finite(value) <= 0) throw new RangeError('Expected a positive size or scale.');
  return value;
}

export function clampZoom(k: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, finite(k)));
}

export function worldToScreen(viewport: Viewport, point: Point): Point {
  return { x: point.x * viewport.k + viewport.x, y: point.y * viewport.k + viewport.y };
}

export function screenToWorld(viewport: Viewport, point: Point): Point {
  const k = positive(viewport.k);
  return { x: (point.x - viewport.x) / k, y: (point.y - viewport.y) / k };
}

/** Delta is in screen pixels, independent of scale. */
export function pan(viewport: Viewport, delta: Point): Viewport {
  return { x: viewport.x + finite(delta.x), y: viewport.y + finite(delta.y), k: viewport.k };
}

/** Factor is multiplicative; clamping preserves the world point beneath the cursor. */
export function zoomAt(viewport: Viewport, cursor: Point, factor: number): Viewport {
  const world = screenToWorld(viewport, cursor);
  const k = clampZoom(viewport.k * positive(factor));
  return { x: cursor.x - world.x * k, y: cursor.y - world.y * k, k };
}

export function centerOn(viewport: Viewport, rect: Rect, size: Size): Viewport {
  const k = clampZoom(viewport.k);
  return {
    x: positive(size.width) / 2 - (rect.x + rect.w / 2) * k,
    y: positive(size.height) / 2 - (rect.y + rect.h / 2) * k,
    k,
  };
}

/** Padding is in screen pixels. Null bounds center the world origin at scale one. */
export function fitToContent(bounds: Rect | null, size: Size, padding = 32): Viewport {
  const width = positive(size.width);
  const height = positive(size.height);
  if (finite(padding) < 0 || padding * 2 >= Math.min(width, height)) {
    throw new RangeError('Padding must leave a positive viewport area.');
  }
  if (bounds === null) return { x: width / 2, y: height / 2, k: 1 };
  if (finite(bounds.w) < 0 || finite(bounds.h) < 0) {
    throw new RangeError('Bounds must have non-negative dimensions.');
  }
  const scaleX = bounds.w === 0 ? Infinity : (width - 2 * padding) / bounds.w;
  const scaleY = bounds.h === 0 ? Infinity : (height - 2 * padding) / bounds.h;
  const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.min(scaleX, scaleY)));
  return centerOn({ x: 0, y: 0, k }, bounds, size);
}

/** World rectangle for a viewport-local screen area. */
export function viewportRect(viewport: Viewport, size: Size): Rect {
  const k = positive(viewport.k);
  return {
    x: -viewport.x / k,
    y: -viewport.y / k,
    w: positive(size.width) / k,
    h: positive(size.height) / k,
  };
}
