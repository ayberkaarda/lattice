import type { HttpTestingController } from '@angular/common/http/testing';

import type { AuthStore } from '../auth/auth.store';
import type { AccessToken, LoginResponse, Problem, Reason, User } from '../http/api-schema';
import { expectRequest } from './http-testing';

export const TEST_USER: User = {
  id: '018f2f4e-0000-7000-8000-000000000001',
  email: 'ada@example.com',
  display_name: 'Ada',
  is_email_verified: true,
  created_at: '2026-11-01T10:00:00Z',
  avatar_url: null,
  preferences: {},
};

export function accessToken(access: string): AccessToken {
  return { access, access_expires_at: '2026-11-26T12:15:00Z' };
}

export function loginResponse(access: string, user: User = TEST_USER): LoginResponse {
  return { ...accessToken(access), user };
}

/**
 * Signs `store` in through the real login call, answering it from the testing backend. It
 * waits for the login request (which starts once the cross-tab lock is granted), so it is
 * deterministic right after other auth calls. Resolves when the session is active; the store's
 * `sessionEpoch()` has then moved on, so start requests that should belong to this session
 * only after awaiting it.
 */
export async function signIn(
  store: AuthStore,
  backend: HttpTestingController,
  access = 'token-1',
  user: User = TEST_USER,
): Promise<void> {
  const done = store.login({ email: user.email, password: 'correct horse battery' });
  (await expectRequest(backend, '/api/v1/auth/login/')).flush(loginResponse(access, user));
  await done;
}

/** Signs `store` out through the real logout call (answered with 204). */
export async function signOut(store: AuthStore, backend: HttpTestingController): Promise<void> {
  const done = store.logout();
  (await expectRequest(backend, '/api/v1/auth/logout/')).flush(null, {
    status: 204,
    statusText: 'No Content',
  });
  await done;
}

export const problemBody = (reason: Reason, status: number): Problem => ({
  type: `urn:lattice:problem:${reason.toLowerCase()}`,
  title: reason,
  status,
  detail: `Failed with ${reason}.`,
  reason,
});
