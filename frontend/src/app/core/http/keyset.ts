import { type Signal, computed, signal } from '@angular/core';
import { type Observable, firstValueFrom } from 'rxjs';

import { type ApiError, toApiError } from './api-error';

/** One page of a keyset-paginated list: `{next, previous, results}`. */
export interface KeysetPage<T> {
  readonly next: string | null;
  readonly previous: string | null;
  readonly results: readonly T[];
}

/**
 * Extracts the opaque `cursor` from a `next`/`previous` link. Only the cursor is reused; the
 * request URL is always rebuilt from the configured API base, never taken from the link.
 */
export function cursorFromLink(link: string | null): string | null {
  if (link === null || link === '') {
    return null;
  }
  try {
    return new URL(link, 'http://cursor.invalid').searchParams.get('cursor');
  } catch {
    return null;
  }
}

/** Loads one page; `cursor` is null for the first page. */
export type KeysetFetch<T> = (cursor: string | null) => Observable<KeysetPage<T>>;

/** Signal-based state of a list that grows page by page ("load more"). */
export interface KeysetPager<T> {
  readonly items: Signal<readonly T[]>;
  readonly loading: Signal<boolean>;
  readonly error: Signal<ApiError | null>;
  /** True until the last page has been loaded. */
  readonly hasMore: Signal<boolean>;
  /** Loads the next page; does nothing while a page is loading or when there is none. */
  loadMore(): Promise<void>;
  /** Drops every loaded page and loads the first one again. */
  reload(): Promise<void>;
}

/** Creates a {@link KeysetPager}. Call `loadMore()` (or `reload()`) to load the first page. */
export function createKeysetPager<T>(fetchPage: KeysetFetch<T>): KeysetPager<T> {
  const items = signal<readonly T[]>([]);
  const loading = signal(false);
  const error = signal<ApiError | null>(null);
  const nextCursor = signal<string | null>(null);
  const started = signal(false);
  const exhausted = signal(false);
  let generation = 0;

  async function load(cursor: string | null): Promise<void> {
    const current = ++generation;
    loading.set(true);
    error.set(null);
    try {
      const page = await firstValueFrom(fetchPage(cursor));
      if (current !== generation) {
        return;
      }
      items.update((loaded) => [...loaded, ...page.results]);
      const next = cursorFromLink(page.next);
      nextCursor.set(next);
      exhausted.set(next === null);
    } catch (caught: unknown) {
      if (current === generation) {
        error.set(toApiError(caught));
      }
    } finally {
      if (current === generation) {
        loading.set(false);
      }
    }
  }

  return {
    items: items.asReadonly(),
    loading: loading.asReadonly(),
    error: error.asReadonly(),
    hasMore: computed(() => !exhausted()),
    loadMore: () => {
      if (loading() || exhausted()) {
        return Promise.resolve();
      }
      const cursor = started() ? nextCursor() : null;
      started.set(true);
      return load(cursor);
    },
    reload: () => {
      items.set([]);
      nextCursor.set(null);
      exhausted.set(false);
      started.set(true);
      return load(null);
    },
  };
}
