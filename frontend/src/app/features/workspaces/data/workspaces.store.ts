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
import type { Workspace, WorkspaceListQuery } from '../../../core/http/api-schema';
import { WorkspacesApi } from '../../../core/http/workspaces-api';
import { isSuperseded } from '../errors';
import {
  type PageFetch,
  type PagedState,
  createPagedLoader,
  initialPagedState,
} from './paged-list';

/** Sort orders the workspace list endpoint accepts. */
export type WorkspaceOrdering = NonNullable<WorkspaceListQuery['ordering']>;

export const WORKSPACE_ORDERINGS: readonly WorkspaceOrdering[] = [
  '-created_at',
  'created_at',
  'name',
  '-name',
];

export const DEFAULT_WORKSPACE_ORDERING: WorkspaceOrdering = '-created_at';

export const WORKSPACE_PAGE_SIZE = 24;

interface WorkspacesState extends PagedState<Workspace> {
  readonly ordering: WorkspaceOrdering;
  readonly creating: boolean;
  readonly createError: ApiError | null;
}

/** The caller's workspaces, page by page, and creating a new one. */
export const WorkspacesStore = signalStore(
  withState<WorkspacesState>({
    ...initialPagedState<Workspace>(),
    ordering: DEFAULT_WORKSPACE_ORDERING,
    creating: false,
    createError: null,
  }),
  withComputed(({ cursor, items, status }) => ({
    hasMore: computed(() => cursor() !== null),
    isEmpty: computed(() => status() === 'ready' && items().length === 0),
  })),
  withProps((store) => ({
    _api: inject(WorkspacesApi),
    _pages: createPagedLoader<Workspace>(store),
  })),
  withMethods((store) => {
    const fetchPage: PageFetch<Workspace> = (cursor) =>
      store._api.list({
        ordering: store.ordering(),
        page_size: WORKSPACE_PAGE_SIZE,
        ...(cursor === null ? {} : { cursor }),
      });

    return {
      load(): Promise<void> {
        return store._pages.first(fetchPage);
      },

      loadMore(): Promise<void> {
        return store._pages.more(fetchPage);
      },

      /** Sorts the list differently; reloads from the first page. */
      setOrdering(ordering: WorkspaceOrdering): Promise<void> {
        if (ordering === store.ordering() && store.status() !== 'idle') {
          return Promise.resolve();
        }
        patchState(store, { ordering });
        return store._pages.first(fetchPage);
      },

      /** Forgets the last create failure, for example once the name was edited. */
      clearCreateError(): void {
        patchState(store, { createError: null });
      },

      /** Creates a workspace; resolves to it, or to null with `createError` set. */
      async create(name: string): Promise<Workspace | null> {
        if (store.creating()) {
          return null;
        }
        patchState(store, { creating: true, createError: null });
        try {
          const workspace = await firstValueFrom(store._api.create({ name }));
          patchState(store, { creating: false });
          return workspace;
        } catch (caught: unknown) {
          const error = toApiError(caught);
          // A result for another session is not this user's failure; nothing is shown.
          patchState(store, { creating: false, createError: isSuperseded(error) ? null : error });
          return null;
        }
      },
    };
  }),
);

export type WorkspacesStore = InstanceType<typeof WorkspacesStore>;
