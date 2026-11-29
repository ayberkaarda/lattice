import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { type Observable } from 'rxjs';

import type {
  JsonResponse,
  MapDuplicateRequest,
  MapListQuery,
  MapSnapshot,
  MapSummary,
  MapUpdateRequest,
  MapWriteRequest,
} from './api-schema';
import { ApiUrl } from './api-url';
import { type KeysetPager, createKeysetPager } from './keyset';
import { toHttpParams } from './query-params';
import { isMapSnapshot } from './contract-guards';
import { isMapSummary, isMapSummaryPage, validated } from './response-guards';

export type MapPage = JsonResponse<'maps_list', 200>;

/** Typed calls to `/workspaces/{slug}/maps/` and `/maps/{map_id}/`. */
@Injectable({ providedIn: 'root' })
export class MapsApi {
  private readonly http = inject(HttpClient);
  private readonly url = inject(ApiUrl);

  list(slug: string, query: MapListQuery = {}): Observable<MapPage> {
    return this.http
      .get<unknown>(this.url.to('/workspaces/{slug}/maps/', { slug }), {
        params: toHttpParams(query),
      })
      .pipe(validated(isMapSummaryPage, 'map list'));
  }

  /** Maps of a workspace, page by page. */
  pager(slug: string, query: Omit<MapListQuery, 'cursor'> = {}): KeysetPager<MapSummary> {
    return createKeysetPager((cursor) =>
      this.list(slug, cursor === null ? query : { ...query, cursor }),
    );
  }

  /** Creates a map and its root node (owners and editors). */
  create(slug: string, body: MapWriteRequest): Observable<MapSummary> {
    return this.http
      .post<unknown>(this.url.to('/workspaces/{slug}/maps/', { slug }), body)
      .pipe(validated(isMapSummary, 'map'));
  }

  get(mapId: string): Observable<MapSummary> {
    return this.http
      .get<unknown>(this.url.to('/maps/{map_id}/', { map_id: mapId }))
      .pipe(validated(isMapSummary, 'map'));
  }

  /** Renames a map; settings change only through `map.update_settings` operations. */
  update(mapId: string, body: MapUpdateRequest): Observable<MapSummary> {
    return this.http
      .patch<unknown>(this.url.to('/maps/{map_id}/', { map_id: mapId }), body)
      .pipe(validated(isMapSummary, 'map'));
  }

  /** Archives a map (owners only); open sockets of the map close with 4410. */
  archive(mapId: string): Observable<MapSummary> {
    return this.http
      .post<unknown>(this.url.to('/maps/{map_id}/archive/', { map_id: mapId }), null)
      .pipe(validated(isMapSummary, 'map'));
  }

  unarchive(mapId: string): Observable<MapSummary> {
    return this.http
      .post<unknown>(this.url.to('/maps/{map_id}/unarchive/', { map_id: mapId }), null)
      .pipe(validated(isMapSummary, 'map'));
  }

  /** Copies the live tree into a new map, by default in the same workspace. */
  duplicate(mapId: string, body: MapDuplicateRequest = {}): Observable<MapSummary> {
    return this.http
      .post<unknown>(this.url.to('/maps/{map_id}/duplicate/', { map_id: mapId }), body)
      .pipe(validated(isMapSummary, 'map'));
  }

  /** Live nodes, links and settings at `version`, read from one consistent database state. */
  snapshot(mapId: string): Observable<MapSnapshot> {
    return this.http
      .get<unknown>(this.url.to('/maps/{map_id}/snapshot/', { map_id: mapId }))
      .pipe(validated(isMapSnapshot, 'snapshot'));
  }
}
