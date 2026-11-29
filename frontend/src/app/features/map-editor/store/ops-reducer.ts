import type {
  CanonicalOperation,
  LinkState,
  NodePlacement,
  NodeState,
  OperationSubmission,
} from '../../../core/ws/generated/messages';
import {
  linkFromState,
  type LinkVM,
  type MapDoc,
  type MapSettings,
  nodeFromState,
  type NodeVM,
} from '../model/map-model';

/**
 * The pure state transitions of the map editor.
 *
 * `applyCanonical` applies an accepted operation (payload **and** result) to canonical state.
 * `applyIntent` applies a local, not yet accepted intent to build the optimistic projection;
 * an intent that no longer fits the state returns a typed "not applicable" result instead of
 * throwing. Neither function mutates its input document.
 */

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A local operation body: a submission without its request identity. */
export type OperationIntent = DistributiveOmit<OperationSubmission, 'client_id' | 'client_seq'>;

/** Why a local intent cannot be applied to the current state. */
export type NotApplicableReason =
  | 'NODE_MISSING'
  | 'PARENT_MISSING'
  | 'ANCHOR_INVALID'
  | 'CYCLE'
  | 'ROOT_IMMUTABLE'
  | 'ID_TAKEN'
  | 'VERSION_MISMATCH'
  | 'LINK_MISSING'
  | 'ENDPOINT_MISSING'
  | 'SELF_LINK'
  | 'LINK_EXISTS';

export type IntentResult =
  | { readonly ok: true; readonly doc: MapDoc }
  | { readonly ok: false; readonly reason: NotApplicableReason };

export type CanonicalResult =
  | { readonly ok: true; readonly doc: MapDoc }
  | { readonly ok: false; readonly reason: 'INCOMPATIBLE'; readonly detail: string };

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE = DIGITS.length;

/** Byte-wise comparison of sibling keys (never locale collation). */
export function compareKeys(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function digitAt(key: string, index: number, fallback: number): number {
  if (index >= key.length) {
    return fallback;
  }
  return DIGITS.indexOf(key.charAt(index));
}

/**
 * A base-62 key strictly between `low` and `high` (`null` meaning unbounded), never ending in
 * `0`. Used only for speculative placement in the optimistic projection; submissions never
 * carry position keys.
 */
export function keyBetween(low: string | null, high: string | null): string {
  const lower = low ?? '';
  if (high !== null && lower >= high) {
    return `${lower}V`;
  }
  let upper = high;
  let prefix = '';
  for (let index = 0; ; index += 1) {
    const a = digitAt(lower, index, 0);
    const b = upper === null ? BASE : digitAt(upper, index, BASE);
    if (a === b) {
      prefix += DIGITS.charAt(a);
      continue;
    }
    if (b - a > 1) {
      return prefix + DIGITS.charAt(Math.floor((a + b) / 2));
    }
    // Adjacent digits: keep the lower one; from here on only the lower bound constrains.
    prefix += DIGITS.charAt(a);
    upper = null;
  }
}

/** RFC 7396 merge of a flat patch: `null` removes a key, other values replace it. */
export function mergePatch<T extends object>(base: T, patch: object): T {
  const merged = new Map<string, unknown>(Object.entries(base));
  for (const [key, value] of Object.entries(patch) as [string, unknown][]) {
    if (value === null) {
      merged.delete(key);
    } else if (value !== undefined) {
      merged.set(key, value);
    }
  }
  return Object.fromEntries(merged) as T;
}

/** Children of every parent, ordered by sibling key. The root is listed under `null`. */
export function buildChildrenIndex(
  nodes: ReadonlyMap<string, NodeVM>,
): ReadonlyMap<string | null, readonly string[]> {
  const groups = new Map<string | null, NodeVM[]>();
  for (const node of nodes.values()) {
    const group = groups.get(node.parentId);
    if (group === undefined) {
      groups.set(node.parentId, [node]);
    } else {
      group.push(node);
    }
  }
  const index = new Map<string | null, readonly string[]>();
  for (const [parentId, group] of groups) {
    group.sort((a, b) => compareKeys(a.position, b.position) || compareKeys(a.id, b.id));
    index.set(
      parentId,
      group.map((node) => node.id),
    );
  }
  return index;
}

/** Ids of `rootId` and all its descendants (depth-first, root first). */
export function subtreeIds(nodes: ReadonlyMap<string, NodeVM>, rootId: string): string[] {
  const index = buildChildrenIndex(nodes);
  const result: string[] = [];
  const stack = [rootId];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (!nodes.has(id)) {
      continue;
    }
    result.push(id);
    const children = index.get(id) ?? [];
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i];
      if (child !== undefined) {
        stack.push(child);
      }
    }
  }
  return result;
}

/** Copy-on-write working copy of a document. */
class Draft {
  version: number;
  settings: MapSettings;
  private nodeMap: ReadonlyMap<string, NodeVM>;
  private linkMap: ReadonlyMap<string, LinkVM>;
  private nodesCopied = false;
  private linksCopied = false;

  constructor(doc: MapDoc) {
    this.version = doc.version;
    this.settings = doc.settings;
    this.nodeMap = doc.nodes;
    this.linkMap = doc.links;
  }

  get nodes(): ReadonlyMap<string, NodeVM> {
    return this.nodeMap;
  }

  get links(): ReadonlyMap<string, LinkVM> {
    return this.linkMap;
  }

  writableNodes(): Map<string, NodeVM> {
    if (!this.nodesCopied) {
      this.nodeMap = new Map(this.nodeMap);
      this.nodesCopied = true;
    }
    return this.nodeMap as Map<string, NodeVM>;
  }

  writableLinks(): Map<string, LinkVM> {
    if (!this.linksCopied) {
      this.linkMap = new Map(this.linkMap);
      this.linksCopied = true;
    }
    return this.linkMap as Map<string, LinkVM>;
  }

  toDoc(): MapDoc {
    return {
      version: this.version,
      settings: this.settings,
      nodes: this.nodeMap,
      links: this.linkMap,
    };
  }
}

function incompatible(detail: string): CanonicalResult {
  return { ok: false, reason: 'INCOMPATIBLE', detail };
}

function upsertNode(draft: Draft, state: NodeState): void {
  draft.writableNodes().set(state.id, nodeFromState(state));
}

function upsertLink(draft: Draft, state: LinkState): void {
  draft.writableLinks().set(state.id, linkFromState(state));
}

/** Applies rebalance placements; returns the id of a node that is not known, if any. */
function applyPlacements(draft: Draft, placements: readonly NodePlacement[]): string | null {
  for (const placement of placements) {
    const node = draft.nodes.get(placement.node_id);
    if (node === undefined) {
      return placement.node_id;
    }
    draft.writableNodes().set(node.id, {
      ...node,
      position: placement.position,
      version: placement.version,
    });
  }
  return null;
}

function removeLinks(draft: Draft, ids: readonly string[]): void {
  for (const id of ids) {
    if (draft.links.has(id)) {
      draft.writableLinks().delete(id);
    }
  }
}

function removeNodes(draft: Draft, ids: readonly string[]): void {
  for (const id of ids) {
    if (draft.nodes.has(id)) {
      draft.writableNodes().delete(id);
    }
  }
}

function applyCanonicalTo(draft: Draft, op: CanonicalOperation): string | null {
  switch (op.kind) {
    case 'node.create': {
      upsertNode(draft, op.result.node);
      const missing = applyPlacements(draft, op.result.rebalanced);
      return missing === null ? null : `rebalanced node ${missing} is unknown`;
    }
    case 'node.update_text': {
      const node = draft.nodes.get(op.payload.node_id);
      if (node === undefined) {
        return `node ${op.payload.node_id} is unknown`;
      }
      draft.writableNodes().set(node.id, {
        ...node,
        text: op.payload.text,
        version: op.result.version,
      });
      return null;
    }
    case 'node.update_style': {
      const node = draft.nodes.get(op.payload.node_id);
      if (node === undefined) {
        return `node ${op.payload.node_id} is unknown`;
      }
      draft.writableNodes().set(node.id, {
        ...node,
        style: op.result.style,
        version: op.result.version,
      });
      return null;
    }
    case 'node.move': {
      const node = draft.nodes.get(op.payload.node_id);
      if (node === undefined) {
        return `node ${op.payload.node_id} is unknown`;
      }
      draft.writableNodes().set(node.id, {
        ...node,
        parentId: op.payload.parent_id,
        position: op.result.position,
        version: op.result.version,
      });
      const missing = applyPlacements(draft, op.result.rebalanced);
      return missing === null ? null : `rebalanced node ${missing} is unknown`;
    }
    case 'node.delete': {
      removeLinks(draft, op.result.link_ids);
      removeNodes(draft, op.result.node_ids);
      return null;
    }
    case 'node.restore': {
      for (const node of op.result.nodes) {
        upsertNode(draft, node);
      }
      for (const link of op.result.links) {
        upsertLink(draft, link);
      }
      removeLinks(draft, op.result.skipped_links);
      const missing = applyPlacements(draft, op.result.rebalanced);
      return missing === null ? null : `rebalanced node ${missing} is unknown`;
    }
    case 'link.create':
    case 'link.restore': {
      upsertLink(draft, op.result.link);
      return null;
    }
    case 'link.update': {
      const link = draft.links.get(op.payload.link_id);
      if (link === undefined) {
        return `link ${op.payload.link_id} is unknown`;
      }
      draft.writableLinks().set(link.id, {
        ...link,
        label: op.payload.label,
        version: op.result.version,
      });
      return null;
    }
    case 'link.delete': {
      removeLinks(draft, [op.payload.link_id]);
      return null;
    }
    case 'map.update_settings': {
      draft.settings = op.result.settings;
      return null;
    }
  }
}

/**
 * Applies an accepted operation to canonical state and advances the document version to its
 * `seq`. Values come from the canonical payload and result, never from rerunning the request.
 * Returns `INCOMPATIBLE` when the operation refers to rows the state does not have, which
 * means the state diverged and needs a snapshot.
 */
export function applyCanonical(doc: MapDoc, op: CanonicalOperation): CanonicalResult {
  const draft = new Draft(doc);
  const problem = applyCanonicalTo(draft, op);
  if (problem !== null) {
    return incompatible(`seq ${String(op.seq)} (${op.kind}): ${problem}`);
  }
  draft.version = op.seq;
  return { ok: true, doc: draft.toDoc() };
}

/**
 * Ids of the live rows whose row write (`last_seq`) an accepted operation advanced: created,
 * edited, moved, restored and rebalanced nodes, and created, edited and restored links.
 * Deleted rows are not listed; they are no longer live.
 */
export function writtenRows(op: CanonicalOperation): readonly string[] {
  switch (op.kind) {
    case 'node.create':
      return [op.result.node.id, ...op.result.rebalanced.map((placement) => placement.node_id)];
    case 'node.update_text':
    case 'node.update_style':
      return [op.payload.node_id];
    case 'node.move':
      return [op.payload.node_id, ...op.result.rebalanced.map((placement) => placement.node_id)];
    case 'node.restore':
      return [
        ...op.result.nodes.map((row) => row.id),
        ...op.result.links.map((row) => row.id),
        ...op.result.rebalanced.map((placement) => placement.node_id),
      ];
    case 'link.create':
    case 'link.restore':
      return [op.result.link.id];
    case 'link.update':
      return [op.payload.link_id];
    case 'node.delete':
    case 'link.delete':
    case 'map.update_settings':
      return [];
  }
}

/** Live sibling ids of `parentId` in order, excluding `excludeId`. */
function siblingsOf(
  nodes: ReadonlyMap<string, NodeVM>,
  parentId: string,
  excludeId: string | null,
): NodeVM[] {
  const siblings: NodeVM[] = [];
  for (const node of nodes.values()) {
    if (node.parentId === parentId && node.id !== excludeId) {
      siblings.push(node);
    }
  }
  siblings.sort((a, b) => compareKeys(a.position, b.position) || compareKeys(a.id, b.id));
  return siblings;
}

/** A speculative key for placing a node after `afterId` (or first) among `siblings`. */
function placeAfter(siblings: readonly NodeVM[], afterId: string | null): string | null {
  if (afterId === null) {
    return keyBetween(null, siblings[0]?.position ?? null);
  }
  const index = siblings.findIndex((node) => node.id === afterId);
  const after = siblings[index];
  if (after === undefined) {
    return null;
  }
  return keyBetween(after.position, siblings[index + 1]?.position ?? null);
}

function isAncestorOrSelf(
  nodes: ReadonlyMap<string, NodeVM>,
  candidateAncestor: string,
  nodeId: string,
): boolean {
  let current: string | null = nodeId;
  let guard = nodes.size + 1;
  while (current !== null && guard > 0) {
    if (current === candidateAncestor) {
      return true;
    }
    current = nodes.get(current)?.parentId ?? null;
    guard -= 1;
  }
  return false;
}

function applyIntentTo(draft: Draft, intent: OperationIntent): NotApplicableReason | null {
  switch (intent.kind) {
    case 'node.create': {
      const { node_id, parent_id, after_id, text, style } = intent.payload;
      if (draft.nodes.has(node_id)) {
        return 'ID_TAKEN';
      }
      if (!draft.nodes.has(parent_id)) {
        return 'PARENT_MISSING';
      }
      const position = placeAfter(siblingsOf(draft.nodes, parent_id, null), after_id);
      if (position === null) {
        return 'ANCHOR_INVALID';
      }
      draft.writableNodes().set(node_id, {
        id: node_id,
        parentId: parent_id,
        position,
        text,
        style,
        version: 0,
      });
      return null;
    }
    case 'node.update_text': {
      const node = draft.nodes.get(intent.payload.node_id);
      if (node === undefined) {
        return 'NODE_MISSING';
      }
      if (node.version !== intent.payload.prev_version) {
        return 'VERSION_MISMATCH';
      }
      draft.writableNodes().set(node.id, {
        ...node,
        text: intent.payload.text,
        version: node.version + 1,
      });
      return null;
    }
    case 'node.update_style': {
      const node = draft.nodes.get(intent.payload.node_id);
      if (node === undefined) {
        return 'NODE_MISSING';
      }
      draft.writableNodes().set(node.id, {
        ...node,
        style: mergePatch(node.style, intent.payload.style_patch),
        version: node.version + 1,
      });
      return null;
    }
    case 'node.move': {
      const { node_id, parent_id, after_id } = intent.payload;
      const node = draft.nodes.get(node_id);
      if (node === undefined) {
        return 'NODE_MISSING';
      }
      if (node.parentId === null) {
        return 'ROOT_IMMUTABLE';
      }
      if (!draft.nodes.has(parent_id)) {
        return 'PARENT_MISSING';
      }
      if (isAncestorOrSelf(draft.nodes, node_id, parent_id)) {
        return 'CYCLE';
      }
      if (after_id === node_id) {
        return 'ANCHOR_INVALID';
      }
      const position = placeAfter(siblingsOf(draft.nodes, parent_id, node_id), after_id);
      if (position === null) {
        return 'ANCHOR_INVALID';
      }
      draft.writableNodes().set(node_id, {
        ...node,
        parentId: parent_id,
        position,
        version: node.version + 1,
      });
      return null;
    }
    case 'node.delete': {
      const node = draft.nodes.get(intent.payload.node_id);
      if (node === undefined) {
        return 'NODE_MISSING';
      }
      if (node.parentId === null) {
        return 'ROOT_IMMUTABLE';
      }
      const removed = new Set(subtreeIds(draft.nodes, node.id));
      const links: string[] = [];
      for (const link of draft.links.values()) {
        if (removed.has(link.sourceId) || removed.has(link.targetId)) {
          links.push(link.id);
        }
      }
      removeLinks(draft, links);
      removeNodes(draft, [...removed]);
      return null;
    }
    case 'link.create': {
      const { link_id, source_id, target_id, label } = intent.payload;
      if (draft.links.has(link_id)) {
        return 'ID_TAKEN';
      }
      if (!draft.nodes.has(source_id) || !draft.nodes.has(target_id)) {
        return 'ENDPOINT_MISSING';
      }
      if (source_id === target_id) {
        return 'SELF_LINK';
      }
      for (const link of draft.links.values()) {
        if (link.sourceId === source_id && link.targetId === target_id) {
          return 'LINK_EXISTS';
        }
      }
      draft.writableLinks().set(link_id, {
        id: link_id,
        sourceId: source_id,
        targetId: target_id,
        label,
        version: 0,
      });
      return null;
    }
    case 'link.update': {
      const link = draft.links.get(intent.payload.link_id);
      if (link === undefined) {
        return 'LINK_MISSING';
      }
      if (link.version !== intent.payload.prev_version) {
        return 'VERSION_MISMATCH';
      }
      draft.writableLinks().set(link.id, {
        ...link,
        label: intent.payload.label,
        version: link.version + 1,
      });
      return null;
    }
    case 'link.delete': {
      if (!draft.links.has(intent.payload.link_id)) {
        return 'LINK_MISSING';
      }
      removeLinks(draft, [intent.payload.link_id]);
      return null;
    }
    case 'map.update_settings': {
      draft.settings = mergePatch(draft.settings, intent.payload.settings_patch);
      return null;
    }
  }
}

/**
 * Applies a local intent optimistically. Existing rows get `version + 1`; new rows get
 * version 0 and a speculative sibling key. The document version does not change.
 */
export function applyIntent(doc: MapDoc, intent: OperationIntent): IntentResult {
  const draft = new Draft(doc);
  const reason = applyIntentTo(draft, intent);
  if (reason !== null) {
    return { ok: false, reason };
  }
  return { ok: true, doc: draft.toDoc() };
}
