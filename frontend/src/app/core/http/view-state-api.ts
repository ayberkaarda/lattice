import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { type Observable, map } from 'rxjs';

import type { NodeViewState, ViewState } from './api-schema';
import { ApiUrl } from './api-url';
import { isNodeViewState, isViewState, validated } from './response-guards';

/**
 * Typed calls to `/maps/{map_id}/view-state/`: the caller's own collapsed nodes. View state is
 * personal; it is never an operation, never broadcast and not part of undo.
 */
@Injectable({ providedIn: 'root' })
export class ViewStateApi {
  private readonly http = inject(HttpClient);
  private readonly url = inject(ApiUrl);

  get(mapId: string): Observable<ViewState> {
    return this.http
      .get<unknown>(this.url.to('/maps/{map_id}/view-state/', { map_id: mapId }))
      .pipe(validated(isViewState, 'view state'));
  }

  /** Marks one live node collapsed (NODE_DELETED for a deleted node). */
  collapse(mapId: string, nodeId: string): Observable<NodeViewState> {
    return this.http
      .put<unknown>(this.nodeUrl(mapId, nodeId), { collapsed: true })
      .pipe(validated(isNodeViewState, 'node view state'));
  }

  /** Clears the collapsed flag of one node; succeeds when it was not set. */
  expand(mapId: string, nodeId: string): Observable<void> {
    return this.http.delete(this.nodeUrl(mapId, nodeId)).pipe(map(() => undefined));
  }

  private nodeUrl(mapId: string, nodeId: string): string {
    return this.url.to('/maps/{map_id}/view-state/nodes/{node_id}/', {
      map_id: mapId,
      node_id: nodeId,
    });
  }
}
