import type { Rect } from '../layout/layout-tree';
import type { NodeVM } from '../model/map-model';
import type { VisibleNode, VisibleTree } from '../store/map.store';
import { deletionRoots, navigate, planDrop, subtreeOf } from './tree-ops';

/**
 * root
 * ├─ a
 * │  ├─ a1
 * │  └─ a2
 * └─ b
 */
const CHILDREN: Readonly<Record<string, readonly string[]>> = {
  root: ['a', 'b'],
  a: ['a1', 'a2'],
  a1: [],
  a2: [],
  b: [],
};
const PARENTS: Readonly<Record<string, string | null>> = {
  root: null,
  a: 'root',
  a1: 'a',
  a2: 'a',
  b: 'root',
};
const childrenOf = (id: string): readonly string[] => CHILDREN[id] ?? [];

const NODES = new Map<string, NodeVM>(
  Object.keys(PARENTS).map((id) => [
    id,
    { id, parentId: PARENTS[id] ?? null, position: 'V', text: id, style: {}, version: 1 },
  ]),
);

function visible(collapsed: ReadonlySet<string> = new Set()): VisibleTree {
  const nodes = new Map<string, VisibleNode>();
  for (const id of Object.keys(PARENTS)) {
    const hidden = [...collapsed].some((c) => subtreeOf(c, childrenOf).has(id) && c !== id);
    if (hidden) continue;
    nodes.set(id, {
      id,
      parentId: PARENTS[id] ?? null,
      children: collapsed.has(id) ? [] : childrenOf(id),
      text: id,
      style: {},
      collapsed: collapsed.has(id),
      hiddenChildren: collapsed.has(id) ? childrenOf(id).length : 0,
      depth: 0,
    });
  }
  return { rootId: 'root', nodes };
}

/** Boxes stacked vertically, 40 high with 20 between them. */
const RECTS = new Map<string, Rect>([
  ['root', { x: 0, y: 0, w: 100, h: 40 }],
  ['a', { x: 200, y: 0, w: 100, h: 40 }],
  ['a1', { x: 400, y: 0, w: 100, h: 40 }],
  ['a2', { x: 400, y: 60, w: 100, h: 40 }],
  ['b', { x: 200, y: 120, w: 100, h: 40 }],
]);

describe('navigate', () => {
  const tree = visible();

  it('starts at the root without a current node', () => {
    expect(navigate(tree, null, 'next')).toBe('root');
    expect(navigate(tree, 'gone', 'child')).toBe('root');
  });

  it('moves to the parent, the first child and siblings', () => {
    expect(navigate(tree, 'a1', 'parent')).toBe('a');
    expect(navigate(tree, 'a', 'child')).toBe('a1');
    expect(navigate(tree, 'a1', 'next')).toBe('a2');
    expect(navigate(tree, 'a2', 'previous')).toBe('a1');
  });

  it('stops at the edges', () => {
    expect(navigate(tree, 'root', 'parent')).toBeNull();
    expect(navigate(tree, 'root', 'next')).toBeNull();
    expect(navigate(tree, 'b', 'child')).toBeNull();
    expect(navigate(tree, 'a2', 'next')).toBeNull();
    expect(navigate(tree, 'a1', 'previous')).toBeNull();
  });

  it('does not enter a collapsed branch', () => {
    expect(navigate(visible(new Set(['a'])), 'a', 'child')).toBeNull();
  });
});

describe('subtreeOf and deletionRoots', () => {
  it('collects a node and everything below it', () => {
    expect([...subtreeOf('a', childrenOf)].sort()).toEqual(['a', 'a1', 'a2']);
    expect(subtreeOf('b', childrenOf).size).toBe(1);
  });

  it('skips the root, unknown ids and nodes whose ancestor is selected', () => {
    expect(deletionRoots(['root', 'a1', 'a', 'b', 'gone'], NODES)).toEqual(['a', 'b']);
    expect(deletionRoots(['root'], NODES)).toEqual([]);
  });
});

describe('planDrop', () => {
  function plan(dragged: string, x: number, y: number) {
    return planDrop(dragged, x, y, RECTS, NODES, childrenOf);
  }

  it('makes the node the last child when dropped on the middle of another', () => {
    expect(plan('b', 450, 20)).toEqual({
      targetId: 'a1',
      zone: 'child',
      valid: true,
      move: { parentId: 'a1', afterId: null },
    });
    expect(plan('b', 250, 20)?.move).toEqual({ parentId: 'a', afterId: 'a2' });
  });

  it('places the node before or after a sibling over its top or bottom band', () => {
    expect(plan('b', 450, 62)).toMatchObject({
      zone: 'before',
      move: { parentId: 'a', afterId: 'a1' },
    });
    expect(plan('b', 450, 98)).toMatchObject({
      zone: 'after',
      move: { parentId: 'a', afterId: 'a2' },
    });
    expect(plan('b', 450, 2)).toMatchObject({
      zone: 'before',
      move: { parentId: 'a', afterId: null },
    });
  });

  it('only accepts children on the root', () => {
    expect(plan('a2', 50, 2)).toMatchObject({
      zone: 'child',
      move: { parentId: 'root', afterId: 'b' },
    });
  });

  it('refuses drops onto the node itself or its own branch', () => {
    expect(plan('a', 250, 20)).toEqual({ targetId: 'a', zone: 'child', valid: false, move: null });
    expect(plan('a', 450, 80)).toMatchObject({ targetId: 'a2', valid: false, move: null });
  });

  it('sends nothing for a drop that keeps the node where it is', () => {
    expect(plan('a2', 450, 20)).toMatchObject({ zone: 'child', valid: true });
    expect(plan('a2', 450, 38)).toMatchObject({ zone: 'after', valid: true, move: null });
    expect(plan('b', 250, 38)).toMatchObject({ zone: 'after', valid: true, move: null });
  });

  it('returns null away from every node', () => {
    expect(plan('b', 150, 300)).toBeNull();
  });
});
