import type { Rect } from '../layout/layout-tree';
import { nonNegative } from '../layout/shared';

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
  const area: Rect = {
    x: viewport.x - margin,
    y: viewport.y - margin,
    w: viewport.w + margin * 2,
    h: viewport.h + margin * 2,
  };
  const nodeIds: string[] = [];
  const edgeIds: string[] = [];
  for (const [id, rect] of nodes) if (intersects(rect, area)) nodeIds.push(id);
  for (const edge of edges) if (intersects(edge.bounds, area)) edgeIds.push(edge.id);
  return { nodeIds, edgeIds, showText: k >= 0.35 };
}
