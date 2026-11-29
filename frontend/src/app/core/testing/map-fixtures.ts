import type { MapSnapshot, MapSummary } from '../http/api-schema';
import type {
  CanonicalOperation,
  HelloMessage,
  NodeState,
  OpBroadcastMessage,
} from '../ws/generated/messages';

export const MAP_ID = '01900000-0000-7000-8000-000000000001';
export const ROOT_ID = '01900000-0000-7000-8000-000000000002';
export const NODE_ID = '01900000-0000-7000-8000-000000000003';
export const CLIENT_ID = '01900000-0000-7000-8000-000000000010';
export const ACTOR_ID = '01900000-0000-7000-8000-000000000020';

/** A syntactically valid ticket (43 base64url characters). */
export const TICKET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq';
export const TICKET_2 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ';

export const MAP_SUMMARY: MapSummary = {
  id: MAP_ID,
  workspace: 'team',
  title: 'Roadmap',
  settings: {},
  version: 0,
  node_count: 1,
  link_count: 0,
  archived_at: null,
  created_at: '2026-11-01T10:00:00Z',
  created_by: ACTOR_ID,
  updated_at: '2026-11-01T10:00:00Z',
};

export const ROOT_NODE: NodeState = {
  id: ROOT_ID,
  parent_id: null,
  position: 'V',
  text: 'Roadmap',
  style: {},
  version: 1,
};

export const SNAPSHOT: MapSnapshot = {
  map_id: MAP_ID,
  version: 0,
  settings: { layout: 'radial' },
  nodes: [ROOT_NODE],
  links: [],
};

/** `node.create` of {@link NODE_ID} under the root, accepted as `seq`. */
export function createOperation(seq = 1, clientSeq = 1): CanonicalOperation {
  return {
    seq,
    actor_id: ACTOR_ID,
    client_id: CLIENT_ID,
    client_seq: clientSeq,
    undo_of_seq: null,
    redo_of_seq: null,
    created_at: '2026-11-29T10:00:00.000000Z',
    kind: 'node.create',
    payload: { node_id: NODE_ID, parent_id: ROOT_ID, after_id: null, text: 'Draft', style: {} },
    result: {
      node: {
        id: NODE_ID,
        parent_id: ROOT_ID,
        position: 'V',
        text: 'Draft',
        style: {},
        version: 1,
      },
      rebalanced: [],
    },
  };
}

/** `map.update_settings` accepted as `seq`. */
export function settingsOperation(
  seq: number,
  clientSeq: number | null = null,
): CanonicalOperation {
  return {
    seq,
    actor_id: ACTOR_ID,
    client_id: clientSeq === null ? null : CLIENT_ID,
    client_seq: clientSeq,
    undo_of_seq: null,
    redo_of_seq: null,
    created_at: '2026-11-29T10:01:00.000000Z',
    kind: 'map.update_settings',
    payload: { settings_patch: { theme: 'moss' } },
    result: { settings: { theme: 'moss' } },
  };
}

export function broadcast(operation: CanonicalOperation): OpBroadcastMessage {
  return { type: 'op.broadcast', ...operation };
}

export function hello(version = 0, role: HelloMessage['role'] = 'editor'): HelloMessage {
  return {
    type: 'hello',
    connection_id: 'connection-a',
    version,
    role,
    presence: [{ connection_id: 'connection-a', user_id: ACTOR_ID, state: {} }],
  };
}
