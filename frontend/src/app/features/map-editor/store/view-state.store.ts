import { inject } from '@angular/core';
import { patchState, signalStore, withMethods, withProps, withState } from '@ngrx/signals';

import { VIEW_STATE_DATA_SOURCE } from './ports';

export type ViewStateStatus = 'idle' | 'loading' | 'ready' | 'error';

interface ViewStateState {
  readonly mapId: string | null;
  /** Node ids the current user collapsed on this map. */
  readonly collapsed: ReadonlySet<string>;
  readonly status: ViewStateStatus;
  readonly error: unknown;
}

const initialState: ViewStateState = {
  mapId: null,
  collapsed: new Set(),
  status: 'idle',
  error: null,
};

function withMember(set: ReadonlySet<string>, id: string, member: boolean): ReadonlySet<string> {
  if (set.has(id) === member) {
    return set;
  }
  const next = new Set(set);
  if (member) {
    next.add(id);
  } else {
    next.delete(id);
  }
  return next;
}

/**
 * The current user's personal collapsed state of the open map. It is never an operation, is
 * not broadcast and is not part of undo. Toggles apply at once and are written with
 * `PUT`/`DELETE view-state/nodes/{id}/`; a failed write is rolled back unless a newer toggle
 * of the same node superseded it.
 */
export const ViewStateStore = signalStore(
  withState(initialState),
  withProps(() => ({
    _source: inject(VIEW_STATE_DATA_SOURCE),
    _tracking: { generation: 0, writes: new Map<string, number>() },
  })),
  withMethods((store) => {
    async function write(nodeId: string, collapsed: boolean): Promise<unknown> {
      const mapId = store.mapId();
      if (mapId === null) {
        return null;
      }
      const generation = store._tracking.generation;
      const ticket = (store._tracking.writes.get(nodeId) ?? 0) + 1;
      store._tracking.writes.set(nodeId, ticket);
      const before = store.collapsed().has(nodeId);
      patchState(store, { collapsed: withMember(store.collapsed(), nodeId, collapsed) });
      try {
        await store._source.setCollapsed(mapId, nodeId, collapsed);
        return null;
      } catch (error: unknown) {
        const current =
          generation === store._tracking.generation &&
          store._tracking.writes.get(nodeId) === ticket;
        if (current) {
          patchState(store, { collapsed: withMember(store.collapsed(), nodeId, before) });
        }
        return error;
      } finally {
        if (store._tracking.writes.get(nodeId) === ticket) {
          store._tracking.writes.delete(nodeId);
        }
      }
    }

    return {
      /** Loads the collapsed set of `mapId`, replacing any other map's state. */
      async load(mapId: string): Promise<void> {
        const generation = ++store._tracking.generation;
        store._tracking.writes.clear();
        patchState(store, { mapId, collapsed: new Set(), status: 'loading', error: null });
        try {
          const ids = await store._source.collapsed(mapId);
          if (generation === store._tracking.generation) {
            // Toggles made while loading win over the loaded answer.
            patchState(store, {
              collapsed: new Set([...ids, ...store.collapsed()]),
              status: 'ready',
            });
          }
        } catch (error: unknown) {
          if (generation === store._tracking.generation) {
            patchState(store, { status: 'error', error });
          }
        }
      },

      isCollapsed(nodeId: string): boolean {
        return store.collapsed().has(nodeId);
      },

      /** Sets one node's collapsed flag; resolves to the error, or null on success. */
      setCollapsed(nodeId: string, collapsed: boolean): Promise<unknown> {
        if (store.collapsed().has(nodeId) === collapsed) {
          return Promise.resolve(null);
        }
        return write(nodeId, collapsed);
      },

      /** Flips one node's collapsed flag; resolves to the error, or null on success. */
      toggle(nodeId: string): Promise<unknown> {
        return write(nodeId, !store.collapsed().has(nodeId));
      },

      /** Forgets the open map (closing the editor). */
      reset(): void {
        store._tracking.generation += 1;
        store._tracking.writes.clear();
        patchState(store, initialState);
      },
    };
  }),
);

export type ViewStateStore = InstanceType<typeof ViewStateStore>;
