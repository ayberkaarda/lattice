import { HttpClient } from '@angular/common/http';
import { Injectable, type Signal, computed, inject, signal } from '@angular/core';
import { EMPTY, type Observable, expand, firstValueFrom } from 'rxjs';

import type { CanonicalOperation, OperationSubmission } from '../ws/generated/messages';
import { type ApiError, toApiError } from './api-error';
import type { OperationPage, UndoRedoRequest } from './api-schema';
import { ApiUrl } from './api-url';
import { toHttpParams } from './query-params';
import { isCanonicalOperation, isOperationPage } from './contract-guards';
import { validated } from './response-guards';

/** Largest `before` the server accepts; it simply returns the newest operations. */
export const NEWEST_BEFORE = Number.MAX_SAFE_INTEGER;

/**
 * Reads a numeric cursor (`since` or `before`) from a page's `next` link. Only the number is
 * reused; the request URL is always rebuilt from the configured API base, never taken from the
 * link. Returns null for the last page or a link without a valid cursor.
 */
export function seqFromLink(link: string | null, name: 'since' | 'before'): number | null {
  if (link === null || link === '') {
    return null;
  }
  let raw: string | null;
  try {
    raw = new URL(link, 'http://cursor.invalid').searchParams.get(name);
  } catch {
    return null;
  }
  if (raw === null || !/^\d{1,16}$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/** Signal-based state of the newest-first operation history ("load older"). */
export interface HistoryPager {
  readonly items: Signal<readonly CanonicalOperation[]>;
  readonly loading: Signal<boolean>;
  readonly error: Signal<ApiError | null>;
  /** True until the oldest page has been loaded. */
  readonly hasMore: Signal<boolean>;
  /** Loads the next older page; does nothing while loading or when there is none. */
  loadMore(): Promise<void>;
  /** Drops every loaded page and loads the newest one again. */
  reload(): Promise<void>;
}

/**
 * Typed calls to `/maps/{map_id}/operations/`, `undo/` and `redo/`. Every canonical operation
 * is checked with the generated contract validator before it is returned.
 */
@Injectable({ providedIn: 'root' })
export class OperationsApi {
  private readonly http = inject(HttpClient);
  private readonly url = inject(ApiUrl);

  /** Catch-up: operations with `seq > since`, ascending. STALE_MAP (410) when too far behind. */
  catchUp(mapId: string, since: number, pageSize?: number): Observable<OperationPage> {
    return this.list(mapId, { since, page_size: pageSize });
  }

  /**
   * Every catch-up page from `since` until the log is exhausted, one emission per page in
   * order. Each next page starts after the last sequence the previous one returned.
   */
  catchUpAll(mapId: string, since: number, pageSize?: number): Observable<OperationPage> {
    return this.catchUp(mapId, since, pageSize).pipe(
      expand((page) => {
        const next = seqFromLink(page.next, 'since');
        return next === null ? EMPTY : this.catchUp(mapId, next, pageSize);
      }),
    );
  }

  /** History: operations with `seq < before`, newest first. Browsing only; never re-apply. */
  history(
    mapId: string,
    before: number = NEWEST_BEFORE,
    pageSize?: number,
  ): Observable<OperationPage> {
    return this.list(mapId, { before, page_size: pageSize });
  }

  /** The map's history, newest first, page by page. Call `loadMore()` for the first page. */
  historyPager(mapId: string, pageSize?: number): HistoryPager {
    const items = signal<readonly CanonicalOperation[]>([]);
    const loading = signal(false);
    const error = signal<ApiError | null>(null);
    const before = signal<number | null>(NEWEST_BEFORE);
    let generation = 0;

    const load = async (cursor: number): Promise<void> => {
      const current = ++generation;
      loading.set(true);
      error.set(null);
      try {
        const page = await firstValueFrom(this.history(mapId, cursor, pageSize));
        if (current !== generation) {
          return;
        }
        items.update((loaded) => [...loaded, ...page.results]);
        before.set(seqFromLink(page.next, 'before'));
      } catch (caught: unknown) {
        if (current === generation) {
          error.set(toApiError(caught));
        }
      } finally {
        if (current === generation) {
          loading.set(false);
        }
      }
    };

    return {
      items: items.asReadonly(),
      loading: loading.asReadonly(),
      error: error.asReadonly(),
      hasMore: computed(() => before() !== null),
      loadMore: () => {
        const cursor = before();
        return loading() || cursor === null ? Promise.resolve() : load(cursor);
      },
      reload: () => {
        items.set([]);
        before.set(NEWEST_BEFORE);
        return load(NEWEST_BEFORE);
      },
    };
  }

  /** Submits one operation; 201 for a new operation, 200 for an idempotent replay. */
  submit(mapId: string, body: OperationSubmission): Observable<CanonicalOperation> {
    return this.http
      .post<unknown>(this.url.to('/maps/{map_id}/operations/', { map_id: mapId }), body)
      .pipe(validated(isCanonicalOperation, 'operation'));
  }

  /** Undoes the caller's newest undoable operation, which must be `expected_target_seq`. */
  undo(mapId: string, body: UndoRedoRequest): Observable<CanonicalOperation> {
    return this.http
      .post<unknown>(this.url.to('/maps/{map_id}/undo/', { map_id: mapId }), body)
      .pipe(validated(isCanonicalOperation, 'operation'));
  }

  /** Redoes an undo; `expected_target_seq` names the undo operation. */
  redo(mapId: string, body: UndoRedoRequest): Observable<CanonicalOperation> {
    return this.http
      .post<unknown>(this.url.to('/maps/{map_id}/redo/', { map_id: mapId }), body)
      .pipe(validated(isCanonicalOperation, 'operation'));
  }

  private list(
    mapId: string,
    query: Readonly<Record<string, number | undefined>>,
  ): Observable<OperationPage> {
    return this.http
      .get<unknown>(this.url.to('/maps/{map_id}/operations/', { map_id: mapId }), {
        params: toHttpParams(query),
      })
      .pipe(validated(isOperationPage, 'operation page'));
  }
}
