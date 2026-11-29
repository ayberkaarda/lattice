import { describe, expect, it } from 'vitest';

import { horizontalLayout } from './horizontal';
import type { LayoutNode, LayoutResult, LayoutTree, TextMeasurer } from './layout-tree';
import { radialLayout } from './radial';

interface BoxStyle {
  readonly w: number;
  readonly h: number;
}

function node(
  id: string,
  parentId: string | null,
  children: readonly string[] = [],
  w = 100,
  h = 20,
): LayoutNode<BoxStyle> {
  return { id, parentId, children, text: id, style: { w, h } };
}

function tree(...nodes: LayoutNode<BoxStyle>[]): LayoutTree<BoxStyle> {
  return { rootId: nodes[0]?.id ?? null, nodes: new Map(nodes.map((n) => [n.id, n])) };
}

const measure: TextMeasurer<BoxStyle> = (text, style) => ({
  width: style.w,
  height: style.h,
  lines: [text],
});

function golden(result: LayoutResult) {
  return [...result].map(([id, r]) => [
    id,
    Number(r.x.toFixed(6)) || 0,
    Number(r.y.toFixed(6)) || 0,
    r.w,
    r.h,
  ]);
}

describe('horizontalLayout', () => {
  it('places an empty tree and a centered singleton', () => {
    expect(golden(horizontalLayout(tree(), measure))).toEqual([]);
    expect(golden(horizontalLayout(tree(node('r', null)), measure))).toEqual([
      ['r', -50, -10, 100, 20],
    ]);
  });

  it('centers the parent over ordered siblings with unequal heights', () => {
    const input = tree(node('r', null, ['a', 'b']), node('a', 'r'), node('b', 'r', [], 80, 60));
    expect(golden(horizontalLayout(input, measure))).toEqual([
      ['r', -50, -10, 100, 20],
      ['a', 130, -42, 100, 20],
      ['b', 140, 2, 80, 60],
    ]);
  });

  it('separates cousin contours and centers both subtree parents', () => {
    const input = tree(
      node('r', null, ['a', 'b']),
      node('a', 'r', ['aa', 'ab']),
      node('aa', 'a'),
      node('ab', 'a'),
      node('b', 'r', ['ba', 'bb']),
      node('ba', 'b'),
      node('bb', 'b'),
    );
    expect(golden(horizontalLayout(input, measure))).toEqual([
      ['r', -50, -10, 100, 20],
      ['a', 130, -54, 100, 20],
      ['aa', 310, -76, 100, 20],
      ['ab', 310, -32, 100, 20],
      ['b', 130, 34, 100, 20],
      ['ba', 310, 12, 100, 20],
      ['bb', 310, 56, 100, 20],
    ]);
  });

  it('keeps unary chains straight with measured depth-column widths', () => {
    const input = tree(
      node('r', null, ['a'], 200),
      node('a', 'r', ['b'], 40),
      node('b', 'a', [], 80),
    );
    expect(golden(horizontalLayout(input, measure, { levelGap: 10 }))).toEqual([
      ['r', -100, -10, 200, 20],
      ['a', 110, -10, 40, 20],
      ['b', 160, -10, 80, 20],
    ]);
  });

  it('uses child order rather than map insertion order and measures once per node', () => {
    const input = tree(node('r', null, ['b', 'a']), node('a', 'r'), node('b', 'r'));
    const calls: string[] = [];
    const result = horizontalLayout(input, (text, style) => {
      calls.push(text);
      return measure(text, style);
    });
    expect(calls).toEqual(['r', 'b', 'a']);
    expect(golden(result)).toEqual([
      ['r', -50, -10, 100, 20],
      ['b', 130, -32, 100, 20],
      ['a', 130, 12, 100, 20],
    ]);
    expect(horizontalLayout(input, measure)).toEqual(result);
    expect(input.nodes.get('r')?.children).toEqual(['b', 'a']);
  });

  it('separates tall descendants even when their parents are short', () => {
    const input = tree(
      node('r', null, ['a', 'b']),
      node('a', 'r', ['aa']),
      node('aa', 'a', [], 100, 200),
      node('b', 'r', ['ba']),
      node('ba', 'b', [], 100, 120),
    );
    const result = horizontalLayout(input, measure);
    const aa = result.get('aa');
    const ba = result.get('ba');
    if (!aa || !ba) throw new Error('Missing descendants.');
    expect(ba.y - (aa.y + aa.h)).toBe(24);
  });
});

describe('radialLayout', () => {
  it('places an empty tree and a centered singleton', () => {
    expect(radialLayout(tree(), measure).size).toBe(0);
    expect(golden(radialLayout(tree(node('r', null)), measure))).toEqual([
      ['r', -50, -10, 100, 20],
    ]);
  });

  it('places four equal sectors clockwise around the centered root', () => {
    const input = tree(
      node('r', null, ['a', 'b', 'c', 'd'], 0, 0),
      ...['a', 'b', 'c', 'd'].map((id) => node(id, 'r', [], 0, 0)),
    );
    expect(golden(radialLayout(input, measure, { levelGap: 100, siblingGap: 0 }))).toEqual([
      ['r', 0, 0, 0, 0],
      ['a', 70.710678, -70.710678, 0, 0],
      ['b', 70.710678, 70.710678, 0, 0],
      ['c', -70.710678, 70.710678, 0, 0],
      ['d', -70.710678, -70.710678, 0, 0],
    ]);
  });

  it('assigns two thirds of the circle to a branch with two of three leaves', () => {
    const input = tree(
      node('r', null, ['a', 'b'], 0, 0),
      node('a', 'r', ['aa', 'ab'], 0, 0),
      node('aa', 'a', [], 0, 0),
      node('ab', 'a', [], 0, 0),
      node('b', 'r', [], 0, 0),
    );
    expect(golden(radialLayout(input, measure, { levelGap: 100, siblingGap: 0 }))).toEqual([
      ['r', 0, 0, 0, 0],
      ['a', 86.60254, 50, 0, 0],
      ['aa', 173.205081, -100, 0, 0],
      ['ab', 0, 200, 0, 0],
      ['b', -86.60254, -50, 0, 0],
    ]);
  });

  it('keeps long single-child paths deterministic without recursion', () => {
    const nodes = Array.from({ length: 5000 }, (_, i) =>
      node(String(i), i === 0 ? null : String(i - 1), i < 4999 ? [String(i + 1)] : []),
    );
    const input = tree(...nodes);
    for (const layout of [radialLayout, horizontalLayout]) {
      const result = layout(input, measure);
      expect(result.size).toBe(5000);
      expect(Number.isFinite(result.get('4999')?.y)).toBe(true);
    }
  });
});

describe('layout input validation', () => {
  for (const layout of [horizontalLayout, radialLayout]) {
    it(`${layout.name} rejects malformed trees and measurements`, () => {
      expect(() => layout(tree(node('r', null, ['missing'])), measure)).toThrow();
      expect(() => layout(tree(node('r', null), node('orphan', null)), measure)).toThrow();
      expect(() => layout(tree(node('r', null, ['a', 'a']), node('a', 'r')), measure)).toThrow();
      expect(() => layout(tree(node('r', null, ['a']), node('a', null)), measure)).toThrow();
      expect(() => layout(tree(node('r', null, [], -1)), measure)).toThrow(RangeError);
      expect(() => layout(tree(node('r', null)), measure, { levelGap: NaN })).toThrow();
      expect(() => layout({ rootId: null, nodes: tree(node('r', null)).nodes }, measure)).toThrow();
    });
  }
});
