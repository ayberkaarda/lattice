import type {
  Cursor,
  LinkState,
  NodeState,
  Settings,
  Style,
} from '../../../core/ws/generated/messages';

/** A node of the map as the editor sees it (canonical or optimistic). */
export interface NodeVM {
  readonly id: string;
  /** `null` only for the root. */
  readonly parentId: string | null;
  /** Sibling order key; compare byte-wise. Optimistic nodes carry a local, speculative key. */
  readonly position: string;
  readonly text: string;
  readonly style: Style;
  /** Row version; 0 for a node that exists only in the optimistic projection. */
  readonly version: number;
}

/** A directed cross-link between two nodes. */
export interface LinkVM {
  readonly id: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly label: string | null;
  /** Row version; 0 for a link that exists only in the optimistic projection. */
  readonly version: number;
}

/** Map-wide settings stored in the operation log (`map.update_settings`). */
export type MapSettings = Settings;

/**
 * Map content at a given operation sequence: the canonical state the server confirmed, or the
 * optimistic projection built by replaying pending intents over it.
 */
export interface MapDoc {
  /** Latest operation sequence reflected (the contiguous cursor for canonical state). */
  readonly version: number;
  readonly settings: MapSettings;
  readonly nodes: ReadonlyMap<string, NodeVM>;
  readonly links: ReadonlyMap<string, LinkVM>;
}

/** Another connection on the map, keyed by its connection id. */
export interface PresenceVM {
  readonly connectionId: string;
  readonly userId: string;
  readonly selection: readonly string[];
  readonly editing: string | null;
  /** Last pointer position in canvas space, or null when unknown or expired. */
  readonly cursor: Cursor | null;
  /** Local clock (ms) of the last observation of this connection. */
  readonly seenAt: number;
  /** Local clock (ms) of the last cursor observation. */
  readonly cursorSeenAt: number;
}

/** Snapshot shape accepted by the store (the REST `Snapshot`, with typed documents). */
export interface MapSnapshot {
  readonly map_id: string;
  readonly version: number;
  readonly settings: object;
  readonly nodes: readonly {
    readonly id: string;
    readonly parent_id: string | null;
    readonly position: string;
    readonly text: string;
    readonly style: object;
    readonly version: number;
  }[];
  readonly links: readonly LinkState[];
}

export function nodeFromState(state: NodeState): NodeVM {
  return {
    id: state.id,
    parentId: state.parent_id,
    position: state.position,
    text: state.text,
    style: state.style,
    version: state.version,
  };
}

export function linkFromState(state: LinkState): LinkVM {
  return {
    id: state.id,
    sourceId: state.source_id,
    targetId: state.target_id,
    label: state.label,
    version: state.version,
  };
}

/** An empty document (no root) used before a snapshot is installed. */
export const EMPTY_DOC: MapDoc = {
  version: 0,
  settings: {},
  nodes: new Map(),
  links: new Map(),
};

/**
 * Builds a document from a snapshot. Style and settings arrive as open records; they were
 * validated by the server, so they are narrowed to the contract shapes here.
 */
export function docFromSnapshot(snapshot: MapSnapshot): MapDoc {
  const nodes = new Map<string, NodeVM>();
  for (const node of snapshot.nodes) {
    nodes.set(node.id, {
      id: node.id,
      parentId: node.parent_id,
      position: node.position,
      text: node.text,
      style: node.style,
      version: node.version,
    });
  }
  const links = new Map<string, LinkVM>();
  for (const link of snapshot.links) {
    links.set(link.id, linkFromState(link));
  }
  return {
    version: snapshot.version,
    settings: snapshot.settings,
    nodes,
    links,
  };
}
