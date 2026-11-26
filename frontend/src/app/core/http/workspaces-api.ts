import { HttpClient, type HttpResourceRef, httpResource } from '@angular/common/http';
import { Injectable, type Injector, inject } from '@angular/core';
import { type Observable, map } from 'rxjs';

import type {
  JsonResponse,
  Workspace,
  WorkspaceListQuery,
  WorkspaceUpdateRequest,
  WorkspaceWriteRequest,
} from './api-schema';
import { ApiUrl } from './api-url';
import { isWorkspace, isWorkspacePage, parseWith, validated } from './response-guards';
import { type KeysetPager, createKeysetPager } from './keyset';
import { toHttpParams } from './query-params';

export type WorkspacePage = JsonResponse<'workspaces_list', 200>;

/** Typed calls to `/workspaces/`. */
@Injectable({ providedIn: 'root' })
export class WorkspacesApi {
  private readonly http = inject(HttpClient);
  private readonly url = inject(ApiUrl);

  list(query: WorkspaceListQuery = {}): Observable<WorkspacePage> {
    return this.http
      .get<unknown>(this.url.to('/workspaces/'), {
        params: toHttpParams(query),
      })
      .pipe(validated(isWorkspacePage, 'workspace list'));
  }

  /** The caller's workspaces, page by page. */
  pager(query: Omit<WorkspaceListQuery, 'cursor'> = {}): KeysetPager<Workspace> {
    return createKeysetPager((cursor) => this.list(cursor === null ? query : { ...query, cursor }));
  }

  get(slug: string): Observable<Workspace> {
    return this.http
      .get<unknown>(this.url.to('/workspaces/{slug}/', { slug }))
      .pipe(validated(isWorkspace, 'workspace'));
  }

  /**
   * One workspace as a resource that reloads when `slug` changes; `undefined` keeps it idle.
   * Call it from an injection context or pass `injector`.
   */
  resource(
    slug: () => string | undefined,
    injector?: Injector,
  ): HttpResourceRef<Workspace | undefined> {
    const parse = parseWith(isWorkspace, 'workspace');
    return httpResource<Workspace>(
      () => {
        const value = slug();
        return value === undefined
          ? undefined
          : this.url.to('/workspaces/{slug}/', { slug: value });
      },
      injector === undefined ? { parse } : { parse, injector },
    );
  }

  create(body: WorkspaceWriteRequest): Observable<Workspace> {
    return this.http
      .post<unknown>(this.url.to('/workspaces/'), body)
      .pipe(validated(isWorkspace, 'workspace'));
  }

  rename(slug: string, body: WorkspaceUpdateRequest): Observable<Workspace> {
    return this.http
      .patch<unknown>(this.url.to('/workspaces/{slug}/', { slug }), body)
      .pipe(validated(isWorkspace, 'workspace'));
  }

  delete(slug: string): Observable<void> {
    return this.http
      .delete(this.url.to('/workspaces/{slug}/', { slug }))
      .pipe(map(() => undefined));
  }
}
