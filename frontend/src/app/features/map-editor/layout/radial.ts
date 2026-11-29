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
  const extent = new Float64Array(t.maxDepth + 1);
  const radius = new Float64Array(t.maxDepth + 1);
  for (let i = count - 1; i >= 0; i--) {
    const node = required(t.nodes[i]);
    let sum = 0;
    for (const id of node.children) sum += leaves[required(t.index.get(id))] ?? 0;
    leaves[i] = Math.max(1, sum);
    const depth = t.depth[i] ?? 0;
    extent[depth] = Math.max(extent[depth] ?? 0, Math.hypot(t.width[i] ?? 0, t.height[i] ?? 0));
  }
  const total = leaves[0] ?? 1;
  // Fit each box's circumscribed circle (plus half the sibling gap) inside its
  // own sector. Disjoint sectors then separate every pair on the same ring,
  // including unequal boxes and sectors, without pairwise collision checks.
  for (let i = 1; i < count; i++) {
    const depth = t.depth[i] ?? 0;
    const halfAngle = Math.min(Math.PI / 2, (Math.PI * (leaves[i] ?? 1)) / total);
    const slotRadius =
      (Math.hypot(t.width[i] ?? 0, t.height[i] ?? 0) + gap) / (2 * Math.sin(halfAngle));
    radius[depth] = Math.max(radius[depth] ?? 0, slotRadius);
  }
  // Adjacent rings have disjoint radial bands, even when a box on an earlier
  // depth is much larger than its descendants. Outer crowding never moves an
  // inner ring away from the root.
  for (let depth = 1; depth <= t.maxDepth; depth++) {
    radius[depth] = Math.max(
      radius[depth] ?? 0,
      (radius[depth - 1] ?? 0) + ((extent[depth - 1] ?? 0) + (extent[depth] ?? 0)) / 2 + levelGap,
    );
  }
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
    const r = radius[t.depth[i] ?? 0] ?? 0;
    const w = t.width[i] ?? 0;
    const h = t.height[i] ?? 0;
    result.set(node.id, {
      x: Math.cos(angle) * r - w / 2,
      y: Math.sin(angle) * r - h / 2,
      w,
      h,
    });
  }
  return result;
}
