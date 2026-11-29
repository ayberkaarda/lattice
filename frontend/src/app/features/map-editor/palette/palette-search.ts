import type { NodeVM } from '../model/map-model';
import { nodeLabel } from '../outline/outline-model';

/** A node as the palette lists it. */
export interface PaletteEntry {
  readonly id: string;
  readonly label: string;
  /** Labels of the ancestors, root first. */
  readonly path: readonly string[];
  readonly depth: number;
  /** True when a collapsed ancestor hides the node on the canvas. */
  readonly hidden: boolean;
  /** Ids of collapsed ancestors (to open before jumping). */
  readonly foldedAncestors: readonly string[];
  /** Normalized text used for matching. */
  readonly key: string;
}

/** A piece of a label; `match` marks the part that matched the query. */
export interface LabelPart {
  readonly text: string;
  readonly match: boolean;
}

export interface PaletteResult {
  readonly entry: PaletteEntry;
  readonly parts: readonly LabelPart[];
}

/** Results shown at most; the list is meant for jumping, not browsing. */
export const MAX_RESULTS = 50;

/** Case- and accent-insensitive form used for matching. */
export function normalize(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase();
}

/** All nodes in outline order (depth first, siblings in order). */
export function paletteEntries(
  nodes: ReadonlyMap<string, NodeVM>,
  childrenIndex: ReadonlyMap<string | null, readonly string[]>,
  rootId: string | null,
  collapsed: ReadonlySet<string>,
): PaletteEntry[] {
  const entries: PaletteEntry[] = [];
  if (rootId === null) {
    return entries;
  }
  interface Frame {
    readonly id: string;
    readonly path: readonly string[];
    readonly folded: readonly string[];
  }
  const stack: Frame[] = [{ id: rootId, path: [], folded: [] }];
  const seen = new Set<string>();
  for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
    const node = nodes.get(frame.id);
    if (node === undefined || seen.has(frame.id)) {
      continue;
    }
    seen.add(frame.id);
    const label = nodeLabel(node.text);
    entries.push({
      id: frame.id,
      label,
      path: frame.path,
      depth: frame.path.length,
      hidden: frame.folded.length > 0,
      foldedAncestors: frame.folded,
      // The full text, not the shortened label, so words late in a long node are found;
      // an empty node stays findable by its placeholder name.
      key: normalize(node.text.replace(/\s+/g, ' ').trim() || label),
    });
    const children = childrenIndex.get(frame.id) ?? [];
    const path = [...frame.path, label];
    const folded = collapsed.has(frame.id) ? [...frame.folded, frame.id] : frame.folded;
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child !== undefined) {
        stack.push({ id: child, path, folded });
      }
    }
  }
  return entries;
}

/** Splits `label` around the first match of `query` (both compared normalized). */
export function highlight(label: string, query: string): LabelPart[] {
  const needle = normalize(query.trim());
  if (needle === '') {
    return [{ text: label, match: false }];
  }
  // Normalizing can change lengths (decomposed accents), so map positions character by character.
  const chars = Array.from(label);
  const normalized = chars.map((char) => normalize(char));
  const joined = normalized.join('');
  const start = joined.indexOf(needle);
  if (start < 0) {
    return [{ text: label, match: false }];
  }
  const end = start + needle.length;
  let offset = 0;
  let from = -1;
  let to = chars.length;
  for (let index = 0; index < chars.length; index += 1) {
    const next = offset + (normalized[index]?.length ?? 0);
    if (from < 0 && next > start) {
      from = index;
    }
    if (next >= end) {
      to = index + 1;
      break;
    }
    offset = next;
  }
  const parts: LabelPart[] = [];
  const before = chars.slice(0, from).join('');
  if (before !== '') parts.push({ text: before, match: false });
  parts.push({ text: chars.slice(from, to).join(''), match: true });
  const after = chars.slice(to).join('');
  if (after !== '') parts.push({ text: after, match: false });
  return parts;
}

function rank(key: string, needle: string): number {
  if (key === needle) {
    return 0;
  }
  if (key.startsWith(needle)) {
    return 1;
  }
  const at = key.indexOf(needle);
  if (at < 0) {
    return -1;
  }
  // A match at the start of a word beats one inside a word.
  return /[\p{L}\p{N}]/u.test(key.charAt(at - 1)) ? 3 : 2;
}

/**
 * Nodes matching `query`, best first: exact label, label prefix, word prefix, then anywhere.
 * Ties keep outline order. An empty query lists the first nodes in outline order.
 */
export function searchNodes(
  entries: readonly PaletteEntry[],
  query: string,
  limit = MAX_RESULTS,
): PaletteResult[] {
  const needle = normalize(query.trim());
  if (needle === '') {
    return entries.slice(0, limit).map((entry) => ({ entry, parts: highlight(entry.label, '') }));
  }
  const scored: { entry: PaletteEntry; score: number; order: number }[] = [];
  entries.forEach((entry, order) => {
    const score = rank(entry.key, needle);
    if (score >= 0) {
      scored.push({ entry, score, order });
    }
  });
  scored.sort((a, b) => a.score - b.score || a.order - b.order);
  return scored
    .slice(0, limit)
    .map(({ entry }) => ({ entry, parts: highlight(entry.label, query) }));
}
