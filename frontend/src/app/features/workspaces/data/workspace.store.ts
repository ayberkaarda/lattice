import { computed, inject } from '@angular/core';
import {
  patchState,
  signalStore,
  withComputed,
  withMethods,
  withProps,
  withState,
} from '@ngrx/signals';
import { firstValueFrom } from 'rxjs';

import { type ApiError, toApiError } from '../../../core/http/api-error';
import type { Role, Workspace } from '../../../core/http/api-schema';
import { WorkspacesApi } from '../../../core/http/workspaces-api';
import { isSuperseded } from '../errors';
import { can } from '../roles';
import type { LoadStatus } from './paged-list';

interface WorkspaceState {
  readonly slug: string | null;
  readonly workspace: Workspace | null;
  readonly status: LoadStatus;
  readonly error: ApiError | null;
  readonly renaming: boolean;
  readonly deleting: boolean;
}

const initialState: WorkspaceState = {
  slug: null,
  workspace: null,
  status: 'idle',
  error: null,
  renaming: false,
  deleting: false,
};

/**
 * The open workspace and the caller's role in it. Provided by the workspace page and shared
 * with its sections (overview, members, invitations, settings).
 */
export const WorkspaceStore = signalStore(
  withState(initialState),
  withComputed(({ workspace }) => {
    const role = computed<Role | null>(() => workspace()?.role ?? null);
    return {
      role,
      isOwner: computed(() => role() === 'owner'),
      canRename: computed(() => can(role(), 'rename')),
      canDelete: computed(() => can(role(), 'delete')),
      canManageMembers: computed(() => can(role(), 'manageMembers')),
    };
  }),
  withProps(() => ({
    _api: inject(WorkspacesApi),
    _load: { generation: 0 },
  })),
  withMethods((store) => {
    async function fetch(slug: string, quiet: boolean, retried = false): Promise<void> {
      const generation = ++store._load.generation;
      if (!quiet) {
        // Flags of a request for the previous workspace must not block or decorate this one.
        patchState(store, {
          slug,
          status: 'loading',
          error: null,
          workspace: null,
          renaming: false,
          deleting: false,
        });
      }
      try {
        const workspace = await firstValueFrom(store._api.get(slug));
        if (generation === store._load.generation) {
          patchState(store, { workspace, status: 'ready', error: null });
        }
      } catch (caught: unknown) {
        if (generation !== store._load.generation) {
          return;
        }
        const error = toApiError(caught);
        if (isSuperseded(error) && !retried) {
          // Read for another session: read once more for the current one.
          await fetch(slug, quiet, true);
          return;
        }
        patchState(store, { status: 'error', error, workspace: null });
      }
    }

    return {
      /** Opens the workspace with `slug`; does nothing if it is already open or opening. */
      load(slug: string): Promise<void> {
        if (slug === store.slug() && store.status() !== 'error' && store.status() !== 'idle') {
          return Promise.resolve();
        }
        return fetch(slug, false);
      },

      /** Loads the workspace again, for example after the server said the role changed. */
      refresh(): Promise<void> {
        const slug = store.slug();
        if (slug === null) {
          return Promise.resolve();
        }
        return fetch(slug, store.status() === 'ready');
      },

      /** Records the caller's new role after they changed it themselves. */
      setOwnRole(role: Role): void {
        const workspace = store.workspace();
        if (workspace !== null) {
          patchState(store, { workspace: { ...workspace, role } });
        }
      },

      /**
       * Renames the open workspace; resolves to the error, or to null on success. The answer is
       * applied only while that workspace is still open, and it wins over an older refresh.
       */
      async rename(name: string): Promise<ApiError | null> {
        const slug = store.slug();
        if (slug === null || store.renaming()) {
          return null;
        }
        patchState(store, { renaming: true });
        try {
          const workspace = await firstValueFrom(store._api.rename(slug, { name }));
          if (store.slug() === slug) {
            if (store.status() === 'ready') {
              // A refresh still in flight was read before the rename; its answer is dropped.
              store._load.generation += 1;
              patchState(store, { workspace });
            }
            patchState(store, { renaming: false });
          }
          return null;
        } catch (caught: unknown) {
          if (store.slug() === slug) {
            patchState(store, { renaming: false });
          }
          return toApiError(caught);
        }
      },

      /**
       * Deletes the workspace with `slug`: the one the owner confirmed, even if another workspace
       * was opened meanwhile. Resolves to the error, or to null on success.
       */
      async remove(slug: string): Promise<ApiError | null> {
        if (store.deleting()) {
          return null;
        }
        const own = store.slug() === slug;
        if (own) {
          patchState(store, { deleting: true });
        }
        try {
          await firstValueFrom(store._api.delete(slug));
          return null;
        } catch (caught: unknown) {
          return toApiError(caught);
        } finally {
          if (own && store.slug() === slug) {
            patchState(store, { deleting: false });
          }
        }
      },
    };
  }),
);

export type WorkspaceStore = InstanceType<typeof WorkspaceStore>;
