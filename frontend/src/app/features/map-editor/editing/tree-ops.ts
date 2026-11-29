import type { Rect } from '../layout/layout-tree';
import type { NodeVM } from '../model/map-model';
import type { VisibleTree } from '../store/map.store';

/** Pure tree helpers for keyboard navigation, subtree deletion and drag-and-drop. */

export type NavDirection = 'parent' | 'child' | 'previous' | 'next';

/**
 * The visible node to move to from `fromId`. Without a current node (or a node that is no
 * longer visible) every direction lands on the root. Returns null when there is nowhere to go.
 */
export function navigate(
  tree: VisibleTree,
  fromId: string | null,
  direction: NavDirection,
): string | null {
  const from = fromId === null ? undefined : tree.nodes.get(fromId);
  if (from === undefined) {
    return tree.rootId;
  }
  switch (direction) {
    case 'parent':
      return from.parentId;
    case 'child':
      return from.children[0] ?? null;
    case 'previous':
    case 'next': {
      const parent = from.parentId === null ? undefined : tree.nodes.get(from.parentId);
      if (parent === undefined) {
        return null;
      }
      const index = parent.children.indexOf(from.id);
      const next = parent.children[direction === 'next' ? index + 1 : index - 1];
      return next ?? null;
    }
  }
}

/** Ids of `rootId` and every node below it (all nodes, not only the visible ones). */
export function subtreeOf(
  rootId: string,
  childrenOf: (id: string) => readonly string[],
): Set<string> {
  const ids = new Set<string>();
  const stack = [rootId];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (ids.has(id)) {
      continue;
    }
    ids.add(id);
    stack.push(...childrenOf(id));
  }
  return ids;
}

/**
 * The selected nodes to delete: the root is left out (it cannot be deleted), and a node whose
 * ancestor is also selected is left out (its ancestor's delete covers it).
 */
export function deletionRoots(
  selected: readonly string[],
  nodes: ReadonlyMap<string, NodeVM>,
): string[] {
  // The root itself is never deleted, so it does not cover the nodes below it.
  const chosen = new Set(selected.filter((id) => nodes.get(id)?.parentId != null));
  return selected.filter((id) => {
    const node = nodes.get(id);
    if (node === undefined || node.parentId === null) {
      return false;
    }
    for (let up: string | null = node.parentId; up !== null; up = nodes.get(up)?.parentId ?? null) {
      if (chosen.has(up)) {
        return false;
      }
    }
    return true;
  });
}

export type DropZone = 'before' | 'after' | 'child';

export interface DropPlan {
  readonly targetId: string;
  readonly zone: DropZone;
  /** False when the drop would put the node inside its own branch (or onto the root's sibling). */
  readonly valid: boolean;
  /** The `node.move` to send; null for an invalid drop or one that changes nothing. */
  readonly move: { readonly parentId: string; readonly afterId: string | null } | null;
}

/** Share of a node's height at its top and bottom edges that drops as a sibling. */
const SIBLING_BAND = 0.28;

/**
 * Where dropping `draggedId` at the world point `(x, y)` would put it. Over the middle of a
 * node it becomes that node's last child; over its top or bottom band it becomes the sibling
 * before or after. The root only takes children. A drop onto the dragged node or anything below
 * it is invalid (the server would refuse it as a cycle).
 */
export function planDrop(
  draggedId: string,
  x: number,
  y: number,
  rects: ReadonlyMap<string, Rect>,
  nodes: ReadonlyMap<string, NodeVM>,
  childrenOf: (id: string) => readonly string[],
): DropPlan | null {
  let targetId: string | null = null;
  let target: Rect | undefined;
  for (const [id, rect] of rects) {
    if (x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h) {
      targetId = id;
      target = rect;
    }
  }
  const node = targetId === null ? undefined : nodes.get(targetId);
  if (targetId === null || target === undefined || node === undefined) {
    return null;
  }
  const band = target.h * SIBLING_BAND;
  let zone: DropZone = 'child';
  if (node.parentId !== null) {
    if (y < target.y + band) {
      zone = 'before';
    } else if (y > target.y + target.h - band) {
      zone = 'after';
    }
  }
  if (subtreeOf(draggedId, childrenOf).has(targetId)) {
    return { targetId, zone, valid: false, move: null };
  }
  const dragged = nodes.get(draggedId);
  let parentId: string;
  let afterId: string | null;
  if (zone === 'child') {
    parentId = targetId;
    const siblings = childrenOf(targetId).filter((id) => id !== draggedId);
    afterId = siblings.at(-1) ?? null;
  } else {
    parentId = node.parentId ?? targetId;
    const siblings = childrenOf(parentId).filter((id) => id !== draggedId);
    const index = siblings.indexOf(targetId);
    afterId = zone === 'after' ? targetId : (siblings[index - 1] ?? null);
  }
  const unchanged =
    dragged?.parentId === parentId && previousSibling(draggedId, parentId, childrenOf) === afterId;
  return { targetId, zone, valid: true, move: unchanged ? null : { parentId, afterId } };
}

function previousSibling(
  id: string,
  parentId: string,
  childrenOf: (id: string) => readonly string[],
): string | null {
  const siblings = childrenOf(parentId);
  const index = siblings.indexOf(id);
  return index > 0 ? (siblings[index - 1] ?? null) : null;
}
