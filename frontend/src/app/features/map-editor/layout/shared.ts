import type { LayoutNode, LayoutTree, TextMeasurer } from './layout-tree';

export function nonNegative(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError('Expected a finite non-negative number.');
  }
  return value;
}

export function required<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error('Invalid layout tree reference.');
  }
  return value;
}

interface PreparedTree<Style> {
  readonly nodes: LayoutNode<Style>[];
  readonly index: Map<string, number>;
  readonly depth: Int32Array;
  readonly end: Int32Array;
  readonly width: Float64Array;
  readonly height: Float64Array;
  readonly levelWidth: Float64Array;
  readonly maxDepth: number;
}

/** Packed scratch arrays keep traversal iterative, including for long chains. */
export function prepareTree<Style>(
  tree: LayoutTree<Style>,
  measure: TextMeasurer<Style>,
): PreparedTree<Style> {
  const count = tree.nodes.size;
  const nodes: LayoutNode<Style>[] = [];
  const index = new Map<string, number>();
  const depth = new Int32Array(count);
  const end = new Int32Array(count);
  const width = new Float64Array(count);
  const height = new Float64Array(count);
  const levelWidth = new Float64Array(count);
  let maxDepth = 0;
  if (tree.rootId === null) {
    if (count !== 0) throw new Error('A non-empty tree requires a root.');
    return { nodes, index, depth, end, width, height, levelWidth, maxDepth };
  }
  const root = required(tree.nodes.get(tree.rootId));
  if (root.parentId !== null) throw new Error('The root must have no parent.');
  const stack = [tree.rootId];
  while (stack.length > 0) {
    const id = required(stack.pop());
    const node = required(tree.nodes.get(id));
    if (id !== node.id || index.has(id)) throw new Error('Invalid or repeated node.');
    const i = nodes.length;
    const parent = node.parentId === null ? -1 : required(index.get(node.parentId));
    const d = parent < 0 ? 0 : (depth[parent] ?? 0) + 1;
    depth[i] = d;
    maxDepth = Math.max(maxDepth, d);
    const box = measure(node.text, node.style);
    width[i] = nonNegative(box.width);
    height[i] = nonNegative(box.height);
    levelWidth[d] = Math.max(levelWidth[d] ?? 0, box.width);
    nodes.push(node);
    index.set(id, i);
    end[i] = i + 1;
    for (let c = node.children.length - 1; c >= 0; c--) {
      const childId = required(node.children[c]);
      if (required(tree.nodes.get(childId)).parentId !== id) {
        throw new Error('Child and parent references disagree.');
      }
      stack.push(childId);
    }
  }
  if (nodes.length !== count) throw new Error('Tree contains unreachable nodes.');
  for (let i = count - 1; i > 0; i--) {
    const parentId = required(nodes[i]).parentId;
    const parent = required(index.get(required(parentId ?? undefined)));
    end[parent] = Math.max(end[parent] ?? 0, end[i] ?? 0);
  }
  return { nodes, index, depth, end, width, height, levelWidth, maxDepth };
}
