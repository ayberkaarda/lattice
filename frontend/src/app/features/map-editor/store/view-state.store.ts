import { inject } from '@angular/core';
import { patchState, signalStore, withMethods, withProps, withState } from '@ngrx/signals';

import { VIEW_STATE_DATA_SOURCE } from './ports';

export type ViewStateStatus = 'idle' | 'loading' | 'ready' | 'error';

interface ViewStateState {
  readonly mapId: string | null;
  /** Node ids the current user collapsed on this map, as displayed. */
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

/** Write state of one node: what the user wants and what the server last confirmed. */
interface NodeWrite {
  desired: boolean;
  confirmed: boolean;
  running: Promise<unknown> | null;
}

interface Tracking {
  generation: number;
  loading: boolean;
  /** Server state as far as known: the loaded set plus confirmed writes. */
  server: Set<string>;
  writes: Map<string, NodeWrite>;
  /** Writes confirmed while the initial GET was in flight; they win over its answer. */
  confirmedWhileLoading: Map<string, boolean>;
}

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

function setMember(set: Set<string>, id: string, member: boolean): void {
  if (member) {
    set.add(id);
  } else {
    set.delete(id);
  }
}

/**
 * The current user's personal collapsed state of the open map. It is never an operation, is
 * not broadcast and is not part of undo. Toggles show at once; per node, one write
 * (`PUT`/`DELETE view-state/nodes/{id}/`) is in flight at a time and the latest wanted value
 * is sent after it, so writes cannot overtake each other. A failed write restores the value
 * the server last confirmed.
 */
export const ViewStateStore = signalStore(
  withState(initialState),
  withProps(() => {
    const tracking: Tracking = {
      generation: 0,
      loading: false,
      server: new Set<string>(),
      writes: new Map<string, NodeWrite>(),
      confirmedWhileLoading: new Map<string, boolean>(),
    };
    return { _source: inject(VIEW_STATE_DATA_SOURCE), _tracking: tracking };
  }),
  withMethods((store) => {
    const tracking = store._tracking;

    function show(nodeId: string, collapsed: boolean): void {
      patchState(store, { collapsed: withMember(store.collapsed(), nodeId, collapsed) });
    }

    async function drain(
      mapId: string,
      nodeId: string,
      write: NodeWrite,
      generation: number,
    ): Promise<unknown> {
      try {
        while (write.desired !== write.confirmed) {
          const value = write.desired;
          try {
            await store._source.setCollapsed(mapId, nodeId, value);
          } catch (error: unknown) {
            if (generation === tracking.generation) {
              write.desired = write.confirmed;
              show(nodeId, write.confirmed);
            }
            return error;
          }
          if (generation !== tracking.generation) {
            return null;
          }
          write.confirmed = value;
          setMember(tracking.server, nodeId, value);
          if (tracking.loading) {
            tracking.confirmedWhileLoading.set(nodeId, value);
          }
        }
        return null;
      } finally {
        // Synchronous with the last check, so a newer wish always starts a new drain.
        write.running = null;
        if (tracking.writes.get(nodeId) === write) {
          tracking.writes.delete(nodeId);
        }
      }
    }

    function request(nodeId: string, desired: boolean): Promise<unknown> {
      const mapId = store.mapId();
      if (mapId === null) {
        return Promise.resolve(null);
      }
      let write = tracking.writes.get(nodeId);
      if (write === undefined) {
        if (store.collapsed().has(nodeId) === desired) {
          return Promise.resolve(null);
        }
        write = { desired, confirmed: tracking.server.has(nodeId), running: null };
        tracking.writes.set(nodeId, write);
      }
      write.desired = desired;
      show(nodeId, desired);
      write.running ??= drain(mapId, nodeId, write, tracking.generation);
      return write.running;
    }

    return {
      /** Loads the collapsed set of `mapId`, replacing any other map's state. */
      async load(mapId: string): Promise<void> {
        const generation = ++tracking.generation;
        tracking.loading = true;
        tracking.server = new Set();
        tracking.writes.clear();
        tracking.confirmedWhileLoading.clear();
        patchState(store, { mapId, collapsed: new Set(), status: 'loading', error: null });
        try {
          const ids = await store._source.collapsed(mapId);
          if (generation !== tracking.generation) {
            return;
          }
          // Writes confirmed during the read are newer than (or reflected in) its answer;
          // wishes still in flight are shown over it.
          const server = new Set(ids);
          for (const [id, value] of tracking.confirmedWhileLoading) {
            setMember(server, id, value);
          }
          const shown = new Set(server);
          for (const [id, write] of tracking.writes) {
            write.confirmed = server.has(id);
            setMember(shown, id, write.desired);
          }
          tracking.server = server;
          tracking.loading = false;
          tracking.confirmedWhileLoading.clear();
          patchState(store, { collapsed: shown, status: 'ready' });
        } catch (error: unknown) {
          if (generation === tracking.generation) {
            tracking.loading = false;
            tracking.confirmedWhileLoading.clear();
            patchState(store, { status: 'error', error });
          }
        }
      },

      isCollapsed(nodeId: string): boolean {
        return store.collapsed().has(nodeId);
      },

      /** Sets one node's collapsed flag; resolves to the error, or null on success. */
      setCollapsed(nodeId: string, collapsed: boolean): Promise<unknown> {
        return request(nodeId, collapsed);
      },

      /** Flips one node's collapsed flag; resolves to the error, or null on success. */
      toggle(nodeId: string): Promise<unknown> {
        return request(nodeId, !store.collapsed().has(nodeId));
      },

      /** Forgets the open map (closing the editor). */
      reset(): void {
        tracking.generation += 1;
        tracking.loading = false;
        tracking.server = new Set();
        tracking.writes.clear();
        tracking.confirmedWhileLoading.clear();
        patchState(store, initialState);
      },
    };
  }),
);

export type ViewStateStore = InstanceType<typeof ViewStateStore>;
