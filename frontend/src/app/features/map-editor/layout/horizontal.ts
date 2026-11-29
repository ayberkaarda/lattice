import type { LayoutOptions, LayoutResult, LayoutTree, TextMeasurer } from './layout-tree';
import { nonNegative, prepareTree, required } from './shared';

/**
 * Reingold-Tilford contour placement, rotated left-to-right. Ordered subtrees are
 * separated at every shared depth, then parents center over their outer children.
 * Scratch storage is O(n); contour walks are O(n * depth), with unary paths skipped.
 */
export function horizontalLayout<Style>(
  tree: LayoutTree<Style>,
  measure: TextMeasurer<Style>,
  options: LayoutOptions = {},
): LayoutResult {
  const gap = nonNegative(options.siblingGap ?? 24);
  const levelGap = nonNegative(options.levelGap ?? 80);
  const t = prepareTree(tree, measure);
  const count = t.nodes.length;
  const y = new Float64Array(count);
  const top = new Float64Array(t.maxDepth + 1);
  const bottom = new Float64Array(t.maxDepth + 1);
  const columns = new Float64Array(t.maxDepth + 1);
  for (let i = count - 1; i >= 0; i--) {
    const children = required(t.nodes[i]).children;
    if (children.length === 0) continue;
    const first = required(t.index.get(required(children[0])));
    const last = required(t.index.get(required(children[children.length - 1])));
    if (children.length > 1) {
      bottom.fill(-Infinity);
      for (const id of children) {
        const child = required(t.index.get(id));
        const end = t.end[child] ?? 0;
        top.fill(Infinity);
        for (let j = child; j < end; j++) {
          const d = t.depth[j] ?? 0;
          top[d] = Math.min(top[d] ?? Infinity, (y[j] ?? 0) - (t.height[j] ?? 0) / 2);
        }
        let shift = 0;
        for (let d = t.depth[child] ?? 0; d <= t.maxDepth; d++) {
          shift = Math.max(shift, (bottom[d] ?? -Infinity) + gap - (top[d] ?? Infinity));
        }
        for (let j = child; j < end; j++) {
          y[j] = (y[j] ?? 0) + shift;
          const d = t.depth[j] ?? 0;
          bottom[d] = Math.max(bottom[d] ?? -Infinity, (y[j] ?? 0) + (t.height[j] ?? 0) / 2);
        }
      }
    }
    y[i] = ((y[first] ?? 0) + (y[last] ?? 0)) / 2;
  }
  for (let d = 1; d <= t.maxDepth; d++) {
    columns[d] =
      (columns[d - 1] ?? 0) +
      (t.levelWidth[d - 1] ?? 0) / 2 +
      levelGap +
      (t.levelWidth[d] ?? 0) / 2;
  }
  const result: LayoutResult = new Map();
  const origin = y[0] ?? 0;
  for (let i = 0; i < count; i++) {
    const w = t.width[i] ?? 0;
    const h = t.height[i] ?? 0;
    result.set(required(t.nodes[i]).id, {
      x: (columns[t.depth[i] ?? 0] ?? 0) - w / 2,
      y: (y[i] ?? 0) - origin - h / 2,
      w,
      h,
    });
  }
  return result;
}
