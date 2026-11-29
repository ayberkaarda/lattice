import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { type Observable } from 'rxjs';

import type { IssuedTicket } from './api-schema';
import { ApiUrl } from './api-url';
import { isIssuedTicket, validated } from './response-guards';

/** Typed calls to `/realtime/tickets/`. */
@Injectable({ providedIn: 'root' })
export class RealtimeApi {
  private readonly http = inject(HttpClient);
  private readonly url = inject(ApiUrl);

  /**
   * A one-time ticket for opening the map's socket or for `auth.renew` on it. It is valid for
   * `expires_in` seconds and consumed by its first use, so fetch one right before each use.
   */
  ticket(mapId: string): Observable<IssuedTicket> {
    return this.http
      .post<unknown>(this.url.to('/realtime/tickets/'), { map_id: mapId })
      .pipe(validated(isIssuedTicket, 'ticket'));
  }
}
