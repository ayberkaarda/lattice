import {
  HttpErrorResponse,
  type HttpEvent,
  HttpEventType,
  type HttpInterceptorFn,
  type HttpRequest,
} from '@angular/common/http';
import { inject } from '@angular/core';
import { type Observable, catchError, from, map, switchMap, throwError } from 'rxjs';

import { AuthStore } from '../auth/auth.store';
import { AUTH_MODE } from './api-context';
import { sessionChanged } from './api-error';
import { ApiUrl } from './api-url';

function withBearer<T>(request: HttpRequest<T>, token: string | null): HttpRequest<T> {
  return token === null
    ? request
    : request.clone({ setHeaders: { Authorization: `Bearer ${token}` } });
}

/**
 * Attaches the in-memory access token to requests for the configured API origin and path only;
 * every other URL is passed through untouched. A 401 triggers one shared refresh (single
 * flight, coordinated across tabs) and a single retry with the new token.
 *
 * Every request is bound to the session generation it was sent in: if the session ends or
 * changes account before the request settles, its result (success or error) is replaced by a
 * `SESSION_CHANGED` error and a 401 is neither refreshed nor retried, so nothing started for
 * one account is ever replayed as, or applied to, another.
 */
export const authInterceptor: HttpInterceptorFn = (request, next) => {
  const mode = request.context.get(AUTH_MODE);
  if (mode === 'none' || !inject(ApiUrl).isApiRequest(request.url)) {
    return next(request);
  }
  const auth = inject(AuthStore);
  const send = (): Observable<HttpEvent<unknown>> => {
    const epoch = auth.sessionEpoch();
    const current = (): boolean => auth.sessionEpoch() === epoch;
    const bound = (source: Observable<HttpEvent<unknown>>): Observable<HttpEvent<unknown>> =>
      source.pipe(
        map((event) => {
          if (event.type === HttpEventType.Response && !current()) {
            throw sessionChanged();
          }
          return event;
        }),
        catchError((error: unknown) => throwError(() => (current() ? error : sessionChanged()))),
      );
    const token = auth.accessToken();
    return bound(next(withBearer(request, token))).pipe(
      catchError((error: unknown) => {
        if (
          mode === 'bearer-no-refresh' ||
          !(error instanceof HttpErrorResponse) ||
          error.status !== 401 ||
          token === null
        ) {
          return throwError(() => error);
        }
        return from(auth.refreshAccessToken(token, epoch)).pipe(
          switchMap((fresh) => {
            if (fresh === null) {
              // The refresh was rejected (the session is over) or belonged to an older session.
              return throwError(() => error);
            }
            return current()
              ? bound(next(withBearer(request, fresh)))
              : throwError(() => sessionChanged());
          }),
        );
      }),
    );
  };
  // A no-refresh request is sent while the session lock is held; waiting for a refresh queued
  // behind that lock would never finish.
  const pending = mode === 'bearer-no-refresh' ? null : auth.pendingRefresh();
  return pending === null ? send() : from(pending).pipe(switchMap(send));
};
