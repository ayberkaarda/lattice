import { type WritableStateSource, getState, patchState } from '@ngrx/signals';
import { type Observable, firstValueFrom } from 'rxjs';

import { type ApiError, toApiError } from '../../../core/http/api-error';
import { type KeysetPage, cursorFromLink } from '../../../core/http/keyset';
import { isSuperseded } from '../errors';

/** `idle` before the first load, then `loading`, `ready` or `error` for the first page. */
export type LoadStatus = 'idle' | 'loading' | 'ready' | 'error';

/** State of a keyset-paginated list that grows with "Load more". */
export interface PagedState<T> {
  readonly items: readonly T[];
  readonly status: LoadStatus;
  /** Error of the first page; the list area shows it instead of items. */
  readonly error: ApiError | null;
  /** Cursor of the next page; null when the last page is loaded. */
  readonly cursor: string | null;
  readonly loadingMore: boolean;
  /** Error of a later page; the loaded items stay visible. */
  readonly moreError: ApiError | null;
}

export function initialPagedState<T>(): PagedState<T> {
  return {
    items: [],
    status: 'idle',
    error: null,
    cursor: null,
    loadingMore: false,
    moreError: null,
  };
}

export type PageFetch<T> = (cursor: string | null) => Observable<KeysetPage<T>>;

/** Loads pages into a store's {@link PagedState}; answers of a superseded load are dropped. */
export interface PagedLoader<T> {
  /** Replaces the list with the first page. */
  first(fetch: PageFetch<T>): Promise<void>;
  /** Appends the next page; does nothing while loading or after the last page. */
  more(fetch: PageFetch<T>): Promise<void>;
  /**
   * Call after a local change (create, remove, ...). A first page that is still loading may have
   * been read before the change, so it is dropped and loaded again.
   */
  invalidate(fetch: PageFetch<T>): Promise<void>;
  /** Changes whenever the list is replaced; a rollback for an older list must not be applied. */
  generation(): number;
}

export interface PagedLoaderOptions<T> {
  /**
   * Cleans the list after a page arrived, for example to drop entries that were removed locally
   * after the page was read, or duplicates of entries already shown.
   */
  readonly normalize?: (items: readonly T[]) => readonly T[];
}

export function createPagedLoader<T>(
  store: WritableStateSource<PagedState<T>>,
  options: PagedLoaderOptions<T> = {},
): PagedLoader<T> {
  const normalize = options.normalize ?? ((items: readonly T[]) => items);
  let generation = 0;

  async function first(fetch: PageFetch<T>, retried = false): Promise<void> {
    const current = ++generation;
    patchState(store, {
      status: 'loading',
      error: null,
      loadingMore: false,
      moreError: null,
    });
    try {
      const page = await firstValueFrom(fetch(null));
      if (current === generation) {
        patchState(store, {
          items: normalize(page.results),
          cursor: cursorFromLink(page.next),
          status: 'ready',
        });
      }
    } catch (caught: unknown) {
      if (current !== generation) {
        return;
      }
      const error = toApiError(caught);
      if (isSuperseded(error) && !retried) {
        // Read for another session: read once more for the current one instead of failing.
        await first(fetch, true);
        return;
      }
      patchState(store, {
        status: 'error',
        error,
        items: [],
        cursor: null,
      });
    }
  }

  return {
    first: (fetch) => first(fetch),

    async more(fetch) {
      const { cursor, loadingMore, status } = getState(store);
      if (cursor === null || loadingMore || status !== 'ready') {
        return;
      }
      const current = generation;
      patchState(store, { loadingMore: true, moreError: null });
      try {
        const page = await firstValueFrom(fetch(cursor));
        if (current === generation) {
          patchState(store, (state) => ({
            items: normalize([...state.items, ...page.results]),
            cursor: cursorFromLink(page.next),
            loadingMore: false,
          }));
        }
      } catch (caught: unknown) {
        if (current === generation) {
          const error = toApiError(caught);
          patchState(store, { loadingMore: false, moreError: isSuperseded(error) ? null : error });
        }
      }
    },

    invalidate(fetch) {
      return getState(store).status === 'loading' ? first(fetch) : Promise.resolve();
    },

    generation: () => generation,
  };
}
