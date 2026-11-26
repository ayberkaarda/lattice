import { HttpContext, HttpContextToken } from '@angular/common/http';

/**
 * How a request authenticates. `bearer` (the default) attaches the in-memory access token to
 * API requests and refreshes it once on 401. `bearer-no-refresh` attaches the token but never
 * refreshes (for calls made while the cross-tab session lock is held). `none` sends no token:
 * used by the public auth endpoints and by the cookie-authenticated refresh and logout calls.
 */
export type AuthMode = 'bearer' | 'bearer-no-refresh' | 'none';

export const AUTH_MODE = new HttpContextToken<AuthMode>(() => 'bearer');

/** Context for a request that must not carry the access token. */
export function withoutBearer(): HttpContext {
  return new HttpContext().set(AUTH_MODE, 'none');
}

/** Context for a bearer request that must not trigger a refresh on 401. */
export function bearerWithoutRefresh(): HttpContext {
  return new HttpContext().set(AUTH_MODE, 'bearer-no-refresh');
}

/** Header the backend requires on cookie-authenticated endpoints (refresh, logout). */
export const CSRF_HEADER = 'X-Lattice-CSRF';
