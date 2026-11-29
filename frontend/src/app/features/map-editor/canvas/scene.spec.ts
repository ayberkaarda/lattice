import type { LinkVM } from '../model/map-model';
import type { VisibleNode, VisibleTree } from '../store/map.store';
import {
  safeColor,
  safeIcon,
  safeLayout,
  safeTheme,
  themeCategory,
  NODE_ICON_PATHS,
} from './node-style';
import { boxExit, buildScene, horizontalEdge, layoutTreeOf, linkCurve, radialEdge } from './scene';
import { approximateWidth, NodeTextMeasurer } from './text-measure';

function visible(
  id: string,
  parentId: string | null,
  children: string[],
  depth: number,
  extra: Partial<VisibleNode> = {},
): VisibleNode {
  return {
    id,
    parentId,
    children,
    text: id.toUpperCase(),
    style: {},
    collapsed: false,
    hiddenChildren: 0,
    depth,
    ...extra,
  };
}

/** root -> a (b, c), root -> d (collapsed, 3 hidden). */
function tree(): VisibleTree {
  return {
    rootId: 'root',
    nodes: new Map([
      ['root', visible('root', null, ['a', 'd'], 0)],
      ['a', visible('a', 'root', ['b', 'c'], 1, { style: { icon: 'star', color: '#AA3F2B' } })],
      ['b', visible('b', 'a', [], 2, { text: 'A much longer leaf label that wraps over lines' })],
      ['c', visible('c', 'a', [], 2, { style: { color: 'red', icon: 'bogus' as never } })],
      ['d', visible('d', 'root', [], 1, { collapsed: true, hiddenChildren: 3 })],
    ]),
  };
}

const link = (id: string, sourceId: string, targetId: string, label: string | null): LinkVM => ({
  id,
  sourceId,
  targetId,
  label,
  version: 1,
});

const measurer = new NodeTextMeasurer(approximateWidth, 'Test');
const measure = measurer.measure.bind(measurer);

describe('node style allowlists', () => {
  it('accepts only #rrggbb colours', () => {
    expect(safeColor('#A1b2C3')).toBe('#a1b2c3');
    expect(safeColor('#abc')).toBeNull();
    expect(safeColor('red')).toBeNull();
    expect(safeColor('#a1b2c3; fill: url(x)')).toBeNull();
    expect(safeColor(12)).toBeNull();
  });

  it('accepts only known icons, themes and layouts', () => {
    expect(safeIcon('star')).toBe('star');
    expect(safeIcon('script')).toBeNull();
    expect(safeIcon(undefined)).toBeNull();
    expect(Object.keys(NODE_ICON_PATHS)).toHaveLength(12);
    expect(safeTheme('cobalt')).toBe('cobalt');
    expect(safeTheme('neon')).toBeNull();
    expect(safeLayout('horizontal')).toBe('horizontal');
    expect(safeLayout('radial')).toBe('radial');
    expect(safeLayout('spiral')).toBe('horizontal');
    expect(safeLayout(undefined)).toBe('horizontal');
  });

  it('maps themes to palette numbers', () => {
    expect(themeCategory(null)).toBeNull();
    expect(themeCategory('clay')).toBe(1);
    expect(themeCategory('orchid')).toBe(8);
  });
});

describe('scene geometry', () => {
  it('builds measurement styles from depth and icons', () => {
    const input = layoutTreeOf(tree());
    expect(input.nodes.get('root')?.style).toEqual({ variant: 'root', icon: false });
    expect(input.nodes.get('a')?.style).toEqual({ variant: 'branch', icon: true });
    expect(input.nodes.get('c')?.style).toEqual({ variant: 'leaf', icon: false });
  });

  it('lays out every visible node with edges, validated styles and toggles', () => {
    for (const layout of ['radial', 'horizontal'] as const) {
      const scene = buildScene(tree(), [], layout, measure);
      expect(scene.layout).toBe(layout);
      expect([...scene.nodes.keys()].sort()).toEqual(['a', 'b', 'c', 'd', 'root']);
      expect(scene.edges.map((edge) => edge.childId).sort()).toEqual(['a', 'b', 'c', 'd']);
      expect(scene.cullEdges).toHaveLength(4);
      expect(scene.bounds).not.toBeNull();

      const a = scene.nodes.get('a');
      expect(a?.color).toBe('#aa3f2b');
      expect(a?.iconPath).toBe(NODE_ICON_PATHS.star);
      expect(a?.iconTransform).toContain('scale(');
      expect(a?.hasChildren).toBe(true);

      const c = scene.nodes.get('c');
      expect(c?.color).toBeNull();
      expect(c?.iconPath).toBeNull();
      expect(c?.hasChildren).toBe(false);

      const b = scene.nodes.get('b');
      expect(b?.lines.length).toBeGreaterThan(1);
      expect(b?.lines[1]?.y).toBeGreaterThan(b?.lines[0]?.y ?? 0);

      const d = scene.nodes.get('d');
      expect(d?.collapsed).toBe(true);
      expect(d?.hasChildren).toBe(true);
      expect(d?.toggleLabel).toBe('+3');

      const root = scene.nodes.get('root');
      expect(root?.variant).toBe('root');
      expect(root?.radius).toBeLessThanOrEqual(22);
      expect(root?.transform).toMatch(/^translate\(-?\d/u);
    }
  });

  it('places horizontal toggles on the right and radial ones away from the parent', () => {
    const horizontal = buildScene(tree(), [], 'horizontal', measure);
    const a = horizontal.nodes.get('a');
    expect(a?.toggleX).toBeGreaterThan(a?.rect.w ?? 0);

    const radial = buildScene(tree(), [], 'radial', measure);
    const d = radial.nodes.get('d');
    const root = radial.rects.get('root');
    if (d === undefined || root === undefined) throw new Error('missing');
    const toggle = { x: d.rect.x + d.toggleX, y: d.rect.y + d.toggleY };
    const centre = { x: d.rect.x + d.rect.w / 2, y: d.rect.y + d.rect.h / 2 };
    const rootCentre = { x: root.x + root.w / 2, y: root.y + root.h / 2 };
    expect(Math.hypot(toggle.x - rootCentre.x, toggle.y - rootCentre.y)).toBeGreaterThan(
      Math.hypot(centre.x - rootCentre.x, centre.y - rootCentre.y),
    );
  });

  it('draws cross-links between visible nodes with optional labels', () => {
    const scene = buildScene(
      tree(),
      [
        link('l1', 'b', 'd', 'informs'),
        link('l2', 'c', 'root', null),
        link('l3', 'c', 'c', null),
        link('l4', 'b', 'gone', null),
        link('l5', 'b', 'c', '   '),
      ],
      'radial',
      measure,
    );
    expect(scene.links.map((item) => item.linkId)).toEqual(['l1', 'l2', 'l5']);
    expect(scene.linksById.get('l:l1')?.label?.lines[0]?.text).toBe('informs');
    expect(scene.linksById.get('l:l2')?.label).toBeNull();
    expect(scene.linksById.get('l:l5')?.label).toBeNull();
    expect(scene.cullEdges.map((edge) => edge.id)).toContain('l:l1');
  });

  it('is empty for an empty tree', () => {
    const scene = buildScene({ rootId: null, nodes: new Map() }, [], 'radial', measure);
    expect(scene.nodes.size).toBe(0);
    expect(scene.bounds).toBeNull();
  });
});

describe('curves', () => {
  const parent = { x: 0, y: 0, w: 100, h: 40 };
  const child = { x: 200, y: 100, w: 80, h: 30 };

  it('leaves a box where the ray crosses its edge', () => {
    expect(boxExit(parent, { x: 1, y: 0 })).toEqual({ x: 100, y: 20 });
    expect(boxExit(parent, { x: 0, y: -1 }, 5)).toEqual({ x: 50, y: -5 });
  });

  it('joins horizontal parents and children side to side, in either direction', () => {
    expect(horizontalEdge(parent, child).d).toBe('M100 20C150 20 150 115 200 115');
    const back = horizontalEdge(child, parent);
    expect(back.d.startsWith('M200 115')).toBe(true);
    const bounds = horizontalEdge(parent, child).bounds;
    expect(bounds.x).toBeLessThan(100);
    expect(bounds.x + bounds.w).toBeGreaterThan(200);
  });

  it('bends radial edges outward from the root', () => {
    const fromRoot = radialEdge(parent, child, { x: 50, y: 20 });
    const fromBranch = radialEdge(child, { x: 400, y: 300, w: 60, h: 20 }, { x: 50, y: 20 });
    expect(fromRoot.d.startsWith('M')).toBe(true);
    expect(fromBranch.d).toContain('C');
  });

  it('bows cross-links to one side and reports their midpoint', () => {
    const curve = linkCurve(parent, child);
    expect(curve.d.startsWith('M')).toBe(true);
    expect(curve.mid.x).toBeGreaterThan(50);
    expect(curve.mid.x).toBeLessThan(240);
    const same = linkCurve(parent, { ...parent });
    expect(Number.isFinite(same.mid.x)).toBe(true);
  });
});
