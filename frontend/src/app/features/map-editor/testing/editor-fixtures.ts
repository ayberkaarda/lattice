import type { MapSnapshot, MapSummary } from '../../../core/http/api-schema';
import type { CanonicalOperation, HelloMessage } from '../../../core/ws/generated/messages';

/** Fixed ids and payloads for the editor page, adapter and map list tests. */

export const FIXTURE_MAP_ID = '01900000-0000-7000-8000-000000000001';
export const FIXTURE_NODE_ID = '01900000-0000-7000-8000-000000000003';
export const FIXTURE_CLIENT_ID = '01900000-0000-7000-8000-000000000010';
export const FIXTURE_ACTOR_ID = '01900000-0000-7000-8000-000000000020';

export function mapSummary(overrides: Partial<MapSummary> = {}): MapSummary {
  return {
    id: FIXTURE_MAP_ID,
    workspace: 'research-lab',
    title: 'Roadmap',
    settings: {},
    version: 0,
    node_count: 1,
    link_count: 0,
    archived_at: null,
    created_at: '2026-11-01T10:00:00Z',
    created_by: FIXTURE_ACTOR_ID,
    updated_at: '2026-11-01T10:00:00Z',
    ...overrides,
  };
}

export const FIXTURE_SNAPSHOT: MapSnapshot = {
  map_id: FIXTURE_MAP_ID,
  version: 0,
  settings: {},
  nodes: [
    {
      id: FIXTURE_NODE_ID,
      parent_id: null,
      position: 'V',
      text: 'Roadmap',
      style: {},
      version: 1,
    },
  ],
  links: [],
};

/** A server-created `map.update_settings` operation accepted as `seq`. */
export function passThroughOperation(seq: number): CanonicalOperation {
  const operation = {
    seq,
    actor_id: FIXTURE_ACTOR_ID,
    client_id: null,
    client_seq: null,
    undo_of_seq: null,
    redo_of_seq: null,
    created_at: '2026-11-29T10:00:00.000000Z',
    kind: 'map.update_settings',
    payload: { settings_patch: { layout: 'radial' } },
    result: { settings: { layout: 'radial' } },
  };
  return operation as unknown as CanonicalOperation;
}

export function helloMessage(version = 0): HelloMessage {
  return {
    type: 'hello',
    connection_id: 'connection-a',
    version,
    role: 'editor',
    presence: [{ connection_id: 'connection-a', user_id: FIXTURE_ACTOR_ID, state: {} }],
  };
}
