import { horizontalLayout } from '../layout/horizontal';
import type { LayoutNode, LayoutTree, Rect, TextMeasurement } from '../layout/layout-tree';
import { radialLayout } from '../layout/radial';
import type { LinkVM } from '../model/map-model';
import type { VisibleTree } from '../store/map.store';
import type { CullEdge } from './culling';
import { type LayoutKind, NODE_ICON_PATHS, safeColor, safeIcon } from './node-style';
import {
  ICON_GAP,
  ICON_SIZE,
  type MeasureStyle,
  type NodeVariant,
  TYPOGRAPHY,
  variantForDepth,
} from './text-measure';

/**
 * Render geometry of the visible map: node boxes with their wrapped lines, tree edges and
 * cross-links as cubic Bezier paths, and the world bounds of each for culling. Everything the
 * template binds is precomputed here, so change detection only compares values.
 */

export type MeasureFn = (text: string, style: MeasureStyle) => TextMeasurement;

export interface SceneLine {
  readonly text: string;
  /** Baseline-centred y of the line, relative to the node box. */
  readonly y: number;
}

export interface SceneNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly depth: number;
  readonly variant: NodeVariant;
  readonly rect: Rect;
  /** `translate(x y)` of the node group. */
  readonly transform: string;
  readonly radius: number;
  readonly lines: readonly SceneLine[];
  /** Centre x of the text block, relative to the node box. */
  readonly textX: number;
  /** Validated `#rrggbb` or null. */
  readonly color: string | null;
  /** Icon glyph path (allowlisted) and its transform, or null. */
  readonly iconPath: string | null;
  readonly iconTransform: string | null;
  readonly hasChildren: boolean;
  readonly collapsed: boolean;
  readonly hiddenChildren: number;
  /** Collapse toggle centre, relative to the node box. */
  readonly toggleX: number;
  readonly toggleY: number;
  /** `translate(toggleX toggleY)` of the toggle group. */
  readonly toggleTransform: string;
  /** `+N` shown on a collapsed node, and the width of its pill. */
  readonly toggleLabel: string;
  readonly toggleWidth: number;
  /** Text of the plain-language label used by assistive tech and tooltips. */
  readonly text: string;
}

export interface SceneEdge {
  /** `e:` plus the child id. */
  readonly id: string;
  readonly childId: string;
  readonly parentId: string;
  readonly depth: number;
  readonly d: string;
  readonly bounds: Rect;
}

export interface SceneLinkLabel {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly lines: readonly SceneLine[];
}

export interface SceneLink {
  /** `l:` plus the link id. */
  readonly id: string;
  readonly linkId: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly d: string;
  readonly bounds: Rect;
  readonly label: SceneLinkLabel | null;
}

export interface Scene {
  readonly layout: LayoutKind;
  readonly nodes: ReadonlyMap<string, SceneNode>;
  readonly rects: ReadonlyMap<string, Rect>;
  readonly edges: readonly SceneEdge[];
  readonly links: readonly SceneLink[];
  /** Edges and links keyed for {@link import('./culling').cull}. */
  readonly cullEdges: readonly CullEdge[];
  readonly edgesById: ReadonlyMap<string, SceneEdge>;
  readonly linksById: ReadonlyMap<string, SceneLink>;
  /** Union of all node boxes, or null for an empty map. */
  readonly bounds: Rect | null;
}

interface Vec {
  readonly x: number;
  readonly y: number;
}

/** Space between a node and the end of a cross-link arrow. */
const LINK_GAP = 6;
/** Extra bounds around paths for stroke width and arrowheads. */
const PATH_PAD = 8;
const TOGGLE_OFFSET = 12;

const SPACING: Readonly<Record<LayoutKind, { siblingGap: number; levelGap: number }>> = {
  horizontal: { siblingGap: 14, levelGap: 72 },
  radial: { siblingGap: 18, levelGap: 56 },
};

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function point(value: Vec): string {
  return `${String(round(value.x))} ${String(round(value.y))}`;
}

function center(rect: Rect): Vec {
  return { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
}

function unit(x: number, y: number): Vec {
  const length = Math.hypot(x, y);
  return length === 0 ? { x: 1, y: 0 } : { x: x / length, y: y / length };
}

/** Where a ray from the centre of `rect` in direction `dir` leaves the box, plus `gap`. */
export function boxExit(rect: Rect, dir: Vec, gap = 0): Vec {
  const c = center(rect);
  const tx = dir.x === 0 ? Infinity : rect.w / 2 / Math.abs(dir.x);
  const ty = dir.y === 0 ? Infinity : rect.h / 2 / Math.abs(dir.y);
  const t = Math.min(tx, ty) + gap;
  return { x: c.x + dir.x * t, y: c.y + dir.y * t };
}

function curveBounds(points: readonly Vec[]): Rect {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  return {
    x: minX - PATH_PAD,
    y: minY - PATH_PAD,
    w: maxX - minX + PATH_PAD * 2,
    h: maxY - minY + PATH_PAD * 2,
  };
}

function cubic(a: Vec, c1: Vec, c2: Vec, b: Vec): { d: string; bounds: Rect } {
  return {
    d: `M${point(a)}C${point(c1)} ${point(c2)} ${point(b)}`,
    bounds: curveBounds([a, c1, c2, b]),
  };
}

/** Tree edge of the horizontal layout: right side of the parent to left side of the child. */
export function horizontalEdge(parent: Rect, child: Rect): { d: string; bounds: Rect } {
  const forward = child.x >= parent.x;
  const a = { x: forward ? parent.x + parent.w : parent.x, y: parent.y + parent.h / 2 };
  const b = { x: forward ? child.x : child.x + child.w, y: child.y + child.h / 2 };
  const mid = (b.x - a.x) / 2;
  return cubic(a, { x: a.x + mid, y: a.y }, { x: b.x - mid, y: b.y }, b);
}

/**
 * Tree edge of the radial layout. It leaves the parent towards the child and bends so both ends
 * follow the outward direction from the root centre, which keeps sibling edges fanning apart.
 */
export function radialEdge(parent: Rect, child: Rect, origin: Vec): { d: string; bounds: Rect } {
  const pc = center(parent);
  const cc = center(child);
  const toChild = unit(cc.x - pc.x, cc.y - pc.y);
  const a = boxExit(parent, toChild);
  const b = boxExit(child, { x: -toChild.x, y: -toChild.y });
  const reach = Math.hypot(b.x - a.x, b.y - a.y) * 0.42;
  const out =
    pc.x === origin.x && pc.y === origin.y ? toChild : unit(pc.x - origin.x, pc.y - origin.y);
  const inward = unit(cc.x - origin.x, cc.y - origin.y);
  return cubic(
    a,
    { x: a.x + out.x * reach, y: a.y + out.y * reach },
    { x: b.x - inward.x * reach, y: b.y - inward.y * reach },
    b,
  );
}

/** Cross-link from `source` to `target`, bowed to one side so it reads apart from tree edges. */
export function linkCurve(source: Rect, target: Rect): { d: string; bounds: Rect; mid: Vec } {
  const sc = center(source);
  const tc = center(target);
  const dir = unit(tc.x - sc.x, tc.y - sc.y);
  const a = boxExit(source, dir, 2);
  const b = boxExit(target, { x: -dir.x, y: -dir.y }, LINK_GAP);
  const distance = Math.hypot(b.x - a.x, b.y - a.y);
  const bow = Math.min(90, distance * 0.22);
  const normal = { x: -dir.y * bow, y: dir.x * bow };
  const c1 = { x: a.x + (b.x - a.x) / 3 + normal.x, y: a.y + (b.y - a.y) / 3 + normal.y };
  const c2 = {
    x: a.x + ((b.x - a.x) * 2) / 3 + normal.x,
    y: a.y + ((b.y - a.y) * 2) / 3 + normal.y,
  };
  const mid = {
    x: (a.x + 3 * c1.x + 3 * c2.x + b.x) / 8,
    y: (a.y + 3 * c1.y + 3 * c2.y + b.y) / 8,
  };
  return { ...cubic(a, c1, c2, b), mid };
}

function lineLayout(lines: readonly string[], variant: MeasureStyle['variant']): SceneLine[] {
  const type = TYPOGRAPHY[variant];
  return lines.map((text, index) => ({
    text,
    y: type.padY + type.lineHeight * (index + 0.5),
  }));
}

function hiddenLabel(count: number): string {
  return count > 999 ? '+999' : `+${String(count)}`;
}

function radiusFor(variant: NodeVariant, height: number): number {
  if (variant === 'root') {
    return Math.min(height / 2, 22);
  }
  return variant === 'branch' ? 10 : 8;
}

function union(rects: Iterable<Rect>): Rect | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const rect of rects) {
    minX = Math.min(minX, rect.x);
    minY = Math.min(minY, rect.y);
    maxX = Math.max(maxX, rect.x + rect.w);
    maxY = Math.max(maxY, rect.y + rect.h);
  }
  return minX === Infinity ? null : { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** The layout tree handed to the layout functions, with measurement styles per node. */
export function layoutTreeOf(tree: VisibleTree): LayoutTree<MeasureStyle> {
  const nodes = new Map<string, LayoutNode<MeasureStyle>>();
  for (const node of tree.nodes.values()) {
    nodes.set(node.id, {
      id: node.id,
      parentId: node.parentId,
      children: node.children,
      text: node.text,
      style: { variant: variantForDepth(node.depth), icon: safeIcon(node.style.icon) !== null },
    });
  }
  return { rootId: tree.rootId, nodes };
}

/** Lays out `tree` with the chosen engine and builds the render geometry. */
export function buildScene(
  tree: VisibleTree,
  links: readonly LinkVM[],
  layout: LayoutKind,
  measure: MeasureFn,
): Scene {
  const input = layoutTreeOf(tree);
  const engine = layout === 'horizontal' ? horizontalLayout : radialLayout;
  const rects = engine(input, measure, SPACING[layout]);
  const rootRect = tree.rootId === null ? undefined : rects.get(tree.rootId);
  const origin = rootRect === undefined ? { x: 0, y: 0 } : center(rootRect);

  const nodes = new Map<string, SceneNode>();
  const edges: SceneEdge[] = [];
  for (const [id, rect] of rects) {
    const visible = tree.nodes.get(id);
    const layoutNode = input.nodes.get(id);
    if (visible === undefined || layoutNode === undefined) {
      continue;
    }
    const style = layoutNode.style;
    const variant = variantForDepth(visible.depth);
    const type = TYPOGRAPHY[variant];
    const box = measure(visible.text, style);
    const icon = safeIcon(visible.style.icon);
    const iconSlot = icon === null ? 0 : ICON_SIZE + (visible.text === '' ? 0 : ICON_GAP);
    const textX = type.padX + iconSlot + (rect.w - type.padX * 2 - iconSlot) / 2;
    const parentRect = visible.parentId === null ? undefined : rects.get(visible.parentId);
    let toggle: Vec;
    if (layout === 'horizontal' || parentRect === undefined) {
      toggle = { x: rect.w + TOGGLE_OFFSET, y: rect.h / 2 };
    } else {
      const c = center(rect);
      const pc = center(parentRect);
      const exit = boxExit(rect, unit(c.x - pc.x, c.y - pc.y), TOGGLE_OFFSET);
      toggle = { x: exit.x - rect.x, y: exit.y - rect.y };
    }
    const iconY = rect.h / 2 - ICON_SIZE / 2;
    nodes.set(id, {
      id,
      parentId: visible.parentId,
      depth: visible.depth,
      variant,
      rect,
      transform: `translate(${point(rect)})`,
      radius: radiusFor(variant, rect.h),
      lines: lineLayout(box.lines, variant),
      textX: round(textX),
      color: safeColor(visible.style.color),
      iconPath: icon === null ? null : NODE_ICON_PATHS[icon],
      iconTransform:
        icon === null
          ? null
          : `translate(${String(type.padX)} ${String(round(iconY))}) scale(${String(ICON_SIZE / 16)})`,
      hasChildren: visible.children.length > 0 || visible.hiddenChildren > 0,
      collapsed: visible.collapsed,
      hiddenChildren: visible.hiddenChildren,
      toggleX: round(toggle.x),
      toggleY: round(toggle.y),
      toggleTransform: `translate(${String(round(toggle.x))} ${String(round(toggle.y))})`,
      toggleLabel: hiddenLabel(visible.hiddenChildren),
      toggleWidth: 14 + hiddenLabel(visible.hiddenChildren).length * 7,
      text: visible.text,
    });
    if (parentRect !== undefined) {
      const curve =
        layout === 'horizontal'
          ? horizontalEdge(parentRect, rect)
          : radialEdge(parentRect, rect, origin);
      edges.push({
        id: `e:${id}`,
        childId: id,
        parentId: visible.parentId ?? '',
        depth: visible.depth,
        ...curve,
      });
    }
  }

  const sceneLinks: SceneLink[] = [];
  for (const link of links) {
    const source = rects.get(link.sourceId);
    const target = rects.get(link.targetId);
    if (source === undefined || target === undefined || link.sourceId === link.targetId) {
      continue;
    }
    const curve = linkCurve(source, target);
    let label: SceneLinkLabel | null = null;
    let bounds = curve.bounds;
    if (link.label !== null && link.label.trim() !== '') {
      const box = measure(link.label, { variant: 'label', icon: false });
      label = {
        x: round(curve.mid.x - box.width / 2),
        y: round(curve.mid.y - box.height / 2),
        w: box.width,
        h: box.height,
        lines: lineLayout(box.lines, 'label'),
      };
      bounds = union([bounds, label]) ?? bounds;
    }
    sceneLinks.push({
      id: `l:${link.id}`,
      linkId: link.id,
      sourceId: link.sourceId,
      targetId: link.targetId,
      d: curve.d,
      bounds,
      label,
    });
  }

  const cullEdges: CullEdge[] = [
    ...edges.map((edge) => ({ id: edge.id, bounds: edge.bounds })),
    ...sceneLinks.map((link) => ({ id: link.id, bounds: link.bounds })),
  ];
  return {
    layout,
    nodes,
    rects,
    edges,
    links: sceneLinks,
    cullEdges,
    edgesById: new Map(edges.map((edge) => [edge.id, edge])),
    linksById: new Map(sceneLinks.map((link) => [link.id, link])),
    bounds: union(rects.values()),
  };
}
