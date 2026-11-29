import type { LayoutOptions, LayoutResult, LayoutTree, TextMeasurer } from './layout-tree';
import { nonNegative, prepareTree, required } from './shared';

/** Full-circle leaf-weighted sectors, starting at twelve o'clock, in child order. */
export function radialLayout<Style>(
  tree: LayoutTree<Style>,
  measure: TextMeasurer<Style>,
  options: LayoutOptions = {},
): LayoutResult {
  const gap = nonNegative(options.siblingGap ?? 24);
  const levelGap = nonNegative(options.levelGap ?? 80);
  const t = prepareTree(tree, measure);
  const count = t.nodes.length;
  const leaves = new Float64Array(count);
  const start = new Float64Array(count);
  let diameter = 0;
  for (let i = count - 1; i >= 0; i--) {
    const node = required(t.nodes[i]);
    let sum = 0;
    for (const id of node.children) sum += leaves[required(t.index.get(id))] ?? 0;
    leaves[i] = Math.max(1, sum);
    diameter = Math.max(diameter, Math.hypot(t.width[i] ?? 0, t.height[i] ?? 0));
  }
  const total = leaves[0] ?? 1;
  // A leaf-slot chord exceeds every box diagonal plus the sibling gap. The same
  // radial step separates rings, so boxes cannot collide across depths either.
  const step = Math.max(
    diameter + levelGap,
    total > 1 ? (diameter + gap) / (2 * Math.sin(Math.PI / total)) : 0,
  );
  const result: LayoutResult = new Map();
  for (let i = 0; i < count; i++) {
    const node = required(t.nodes[i]);
    let offset = start[i] ?? 0;
    for (const id of node.children) {
      const child = required(t.index.get(id));
      start[child] = offset;
      offset += leaves[child] ?? 0;
    }
    const angle = -Math.PI / 2 + (2 * Math.PI * ((start[i] ?? 0) + (leaves[i] ?? 0) / 2)) / total;
    const radius = (t.depth[i] ?? 0) * step;
    const w = t.width[i] ?? 0;
    const h = t.height[i] ?? 0;
    result.set(node.id, {
      x: Math.cos(angle) * radius - w / 2,
      y: Math.sin(angle) * radius - h / 2,
      w,
      h,
    });
  }
  return result;
}
