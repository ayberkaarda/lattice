import type { CanonicalOperation } from '../../../core/ws/generated/messages';
import { nodeLabel } from '../outline/outline-model';

/** Endpoints of a link, as far as the editor knows them. */
export interface LinkEnds {
  readonly sourceId: string;
  readonly targetId: string;
}

/** What the panel knows about rows that may no longer exist. */
export interface HistoryLookup {
  /** Current or last known text of a node; undefined when unknown. */
  nodeText(id: string): string | undefined;
  /** Endpoints of a link; undefined when unknown. */
  linkEnds(id: string): LinkEnds | undefined;
}

/** Operations by the same person within the same minute (when the minute is known). */
export interface HistoryGroup {
  readonly key: string;
  readonly actorId: string;
  /** Local time (ms) of the newest operation with a known time, or null. */
  readonly time: number | null;
  /** Newest first. */
  readonly operations: readonly CanonicalOperation[];
}

const MINUTE = 60_000;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Creation time embedded in a UUIDv7 (the first 48 bits), or null for other ids. */
export function uuidv7Time(id: string): number | null {
  if (!UUID_V7.test(id)) {
    return null;
  }
  return Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}

/**
 * When an operation happened, as far as the client can tell. Canonical operations carry no
 * timestamp in the contract, so this uses the UUIDv7 of rows created by the operation; other
 * operations return null unless the caller observed them arrive.
 */
export function operationTime(op: CanonicalOperation): number | null {
  switch (op.kind) {
    case 'node.create':
      return uuidv7Time(op.payload.node_id);
    case 'link.create':
      return uuidv7Time(op.payload.link_id);
    default:
      return null;
  }
}

/** Nodes an operation touched (links count through their endpoints). */
export function affectedNodes(op: CanonicalOperation, lookup: HistoryLookup): string[] {
  const ends = (linkId: string): string[] => {
    const link = lookup.linkEnds(linkId);
    return link === undefined ? [] : [link.sourceId, link.targetId];
  };
  switch (op.kind) {
    case 'node.create':
    case 'node.update_text':
    case 'node.update_style':
    case 'node.move':
      return [op.payload.node_id];
    case 'node.delete':
      return op.result.node_ids.length > 0 ? [...op.result.node_ids] : [op.payload.node_id];
    case 'node.restore':
      return op.result.nodes.length > 0
        ? op.result.nodes.map((node) => node.id)
        : [op.payload.node_id];
    case 'link.create':
      return [op.payload.source_id, op.payload.target_id];
    case 'link.restore':
      return [op.result.link.source_id, op.result.link.target_id];
    case 'link.update':
    case 'link.delete':
      return ends(op.payload.link_id);
    case 'map.update_settings':
      return [];
  }
}

function quoted(lookup: HistoryLookup, id: string): string {
  const text = lookup.nodeText(id);
  return text === undefined
    ? $localize`:@@mapEditor.history.someNode:a node`
    : `“${nodeLabel(text)}”`;
}

function more(count: number): string {
  return count <= 1 ? '' : $localize`:@@mapEditor.history.more: and ${count - 1}:count: more`;
}

/** One line describing what an operation did, in the user's words. */
export function describeOperation(op: CanonicalOperation, lookup: HistoryLookup): string {
  switch (op.kind) {
    case 'node.create': {
      const name = `“${nodeLabel(op.payload.text)}”`;
      return $localize`:@@mapEditor.history.create:Added ${name}:name:`;
    }
    case 'node.update_text': {
      const name = `“${nodeLabel(op.payload.text)}”`;
      return $localize`:@@mapEditor.history.text:Changed text to ${name}:name:`;
    }
    case 'node.update_style': {
      const name = quoted(lookup, op.payload.node_id);
      return $localize`:@@mapEditor.history.style:Restyled ${name}:name:`;
    }
    case 'node.move': {
      const name = quoted(lookup, op.payload.node_id);
      const parent = quoted(lookup, op.payload.parent_id);
      return $localize`:@@mapEditor.history.move:Moved ${name}:name: under ${parent}:parent:`;
    }
    case 'node.delete': {
      const name = quoted(lookup, op.payload.node_id);
      const rest = more(op.result.node_ids.length);
      return $localize`:@@mapEditor.history.delete:Deleted ${name}:name:${rest}:more:`;
    }
    case 'node.restore': {
      const root = op.result.nodes.find((node) => node.id === op.payload.node_id);
      const name =
        root === undefined ? quoted(lookup, op.payload.node_id) : `“${nodeLabel(root.text)}”`;
      const rest = more(op.result.nodes.length);
      return $localize`:@@mapEditor.history.restore:Restored ${name}:name:${rest}:more:`;
    }
    case 'link.create': {
      const source = quoted(lookup, op.payload.source_id);
      const target = quoted(lookup, op.payload.target_id);
      return $localize`:@@mapEditor.history.link:Linked ${source}:source: to ${target}:target:`;
    }
    case 'link.update': {
      const label = op.payload.label;
      if (label === null || label.trim() === '') {
        return $localize`:@@mapEditor.history.linkUnlabel:Removed a link label`;
      }
      const name = `“${label.trim()}”`;
      return $localize`:@@mapEditor.history.linkLabel:Labelled a link ${name}:label:`;
    }
    case 'link.delete':
      return $localize`:@@mapEditor.history.unlink:Removed a link`;
    case 'link.restore':
      return $localize`:@@mapEditor.history.relink:Restored a link`;
    case 'map.update_settings': {
      const patch = op.payload.settings_patch;
      if (patch.layout === 'radial') {
        return $localize`:@@mapEditor.history.layoutRadial:Switched to the radial layout`;
      }
      if (patch.layout === 'horizontal') {
        return $localize`:@@mapEditor.history.layoutHorizontal:Switched to the tree layout`;
      }
      if (patch.theme !== undefined) {
        return $localize`:@@mapEditor.history.theme:Changed the map theme`;
      }
      return $localize`:@@mapEditor.history.settings:Changed map settings`;
    }
  }
}

/**
 * Groups newest-first operations into runs by the same actor. A run is split when two
 * operations have known times in different minutes.
 */
export function groupOperations(
  operations: readonly CanonicalOperation[],
  timeOf: (op: CanonicalOperation) => number | null,
): HistoryGroup[] {
  const groups: {
    key: string;
    actorId: string;
    time: number | null;
    operations: CanonicalOperation[];
  }[] = [];
  for (const op of operations) {
    const time = timeOf(op);
    const last = groups.at(-1);
    const sameMinute =
      last === undefined ||
      time === null ||
      last.time === null ||
      Math.floor(time / MINUTE) === Math.floor(last.time / MINUTE);
    if (last?.actorId === op.actor_id && sameMinute) {
      last.operations.push(op);
      last.time ??= time;
    } else {
      groups.push({ key: `g${String(op.seq)}`, actorId: op.actor_id, time, operations: [op] });
    }
  }
  return groups;
}

/** Remembers node texts and link endpoints seen in loaded operations (for deleted rows). */
export function knownRows(operations: readonly CanonicalOperation[]): {
  texts: Map<string, string>;
  links: Map<string, LinkEnds>;
} {
  const texts = new Map<string, string>();
  const links = new Map<string, LinkEnds>();
  // Oldest first, so later texts win.
  for (let index = operations.length - 1; index >= 0; index -= 1) {
    const op = operations[index];
    switch (op?.kind) {
      case 'node.create':
      case 'node.update_text':
        texts.set(op.payload.node_id, op.payload.text);
        break;
      case 'node.restore':
        for (const node of op.result.nodes) {
          texts.set(node.id, node.text);
        }
        for (const link of op.result.links) {
          links.set(link.id, { sourceId: link.source_id, targetId: link.target_id });
        }
        break;
      case 'link.create':
        links.set(op.payload.link_id, {
          sourceId: op.payload.source_id,
          targetId: op.payload.target_id,
        });
        break;
      case 'link.restore':
        links.set(op.result.link.id, {
          sourceId: op.result.link.source_id,
          targetId: op.result.link.target_id,
        });
        break;
      default:
        break;
    }
  }
  return { texts, links };
}
