import type { NodeVM } from '../model/map-model';

/** One node of the outline: what the tree item shows and whether it has a hidden branch. */
export interface OutlineEntry {
  readonly id: string;
  /** Accessible name: the node text on one line, or a placeholder for an empty node. */
  readonly label: string;
  /** Ordered child ids (all of them, also when collapsed). */
  readonly children: readonly string[];
  readonly collapsed: boolean;
}

/** Name used for nodes without text. */
export const UNTITLED_NODE = $localize`:@@mapEditor.node.untitled:Untitled node`;

const MAX_LABEL = 160;

/** A node's text as a single line for lists and announcements. */
export function nodeLabel(text: string | undefined): string {
  const line = (text ?? '').replace(/\s+/g, ' ').trim();
  if (line === '') {
    return UNTITLED_NODE;
  }
  return line.length > MAX_LABEL ? `${line.slice(0, MAX_LABEL - 1)}…` : line;
}

/**
 * Builds the outline entries reachable from the root. A collapsed node keeps its children
 * list (so the tree knows it is expandable) but its descendants are not visited.
 */
export function outlineEntries(
  nodes: ReadonlyMap<string, NodeVM>,
  childrenIndex: ReadonlyMap<string | null, readonly string[]>,
  rootId: string | null,
  collapsed: ReadonlySet<string>,
): ReadonlyMap<string, OutlineEntry> {
  const entries = new Map<string, OutlineEntry>();
  if (rootId === null) {
    return entries;
  }
  const stack = [rootId];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    const node = nodes.get(id);
    if (node === undefined || entries.has(id)) {
      continue;
    }
    const children = childrenIndex.get(id) ?? [];
    const isCollapsed = children.length > 0 && collapsed.has(id);
    entries.set(id, { id, label: nodeLabel(node.text), children, collapsed: isCollapsed });
    if (!isCollapsed) {
      for (let index = children.length - 1; index >= 0; index -= 1) {
        const child = children[index];
        if (child !== undefined) {
          stack.push(child);
        }
      }
    }
  }
  return entries;
}
