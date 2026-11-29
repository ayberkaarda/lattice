import type { Rect } from '../layout/layout-tree';
import { nonNegative } from '../layout/shared';
import type { Size } from './viewport';

export interface CullEdge {
  readonly id: string;
  /** World bounds of the entire path, including Bezier control points and markers. */
  readonly bounds: Rect;
}

export interface CullingResult {
  readonly nodeIds: readonly string[];
  readonly edgeIds: readonly string[];
  readonly showText: boolean;
}

/** Boundary contact counts as intersection. */
export function intersects(a: Rect, b: Rect): boolean {
  return a.x <= b.x + b.w && a.x + a.w >= b.x && a.y <= b.y + b.h && a.y + a.h >= b.y;
}

/** `rect` grown by `margin` on every side. */
export function expand(rect: Rect, margin: number): Rect {
  return { x: rect.x - margin, y: rect.y - margin, w: rect.w + margin * 2, h: rect.h + margin * 2 };
}

/**
 * True while an earlier culling pass over `area` is still complete for `viewport`: the viewport
 * lies inside `area` with at least `slack` to spare on every side. With `maxSize`, an area wider
 * or taller than that (left over from a wider view before zooming in) no longer counts, so the
 * rendered set shrinks again. All values are in world units.
 */
export function covers(area: Rect, viewport: Rect, slack: number, maxSize?: Size): boolean {
  if (maxSize !== undefined && (area.w > maxSize.width || area.h > maxSize.height)) {
    return false;
  }
  return (
    area.x <= viewport.x - slack &&
    area.y <= viewport.y - slack &&
    area.x + area.w >= viewport.x + viewport.w + slack &&
    area.y + area.h >= viewport.y + viewport.h + slack
  );
}

/** Margin is in world units. Edges are independent of endpoint visibility. */
export function cull(
  nodes: ReadonlyMap<string, Rect>,
  edges: readonly CullEdge[],
  viewport: Rect,
  margin: number,
  k: number,
): CullingResult {
  nonNegative(margin);
  nonNegative(k);
  const area = expand(viewport, margin);
  const nodeIds: string[] = [];
  const edgeIds: string[] = [];
  for (const [id, rect] of nodes) if (intersects(rect, area)) nodeIds.push(id);
  for (const edge of edges) if (intersects(edge.bounds, area)) edgeIds.push(edge.id);
  return { nodeIds, edgeIds, showText: k >= 0.35 };
}
