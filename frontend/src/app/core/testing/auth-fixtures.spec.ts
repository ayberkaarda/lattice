import { HttpClient } from '@angular/common/http';
import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';

import { AuthStore } from '../auth/auth.store';
import { SESSION_LOCK_MANAGER } from '../auth/session-sync';
import { TEST_USER, accessToken, signIn, signOut } from './auth-fixtures';
import { expectRequest, provideApiTesting, settle } from './http-testing';
import { FakeLockManager } from './session-fakes';

const OTHER = { ...TEST_USER, id: 'user-b', email: 'bob@example.com' };

function setup() {
  TestBed.configureTestingModule({ providers: provideApiTesting() });
  return { store: TestBed.inject(AuthStore), backend: TestBed.inject(HttpTestingController) };
}

describe('auth test helpers', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('signIn and signOut work back to back, and requests after signIn carry the new token', async () => {
    const { store, backend } = setup();

    await signIn(store, backend, 'token-a');
    await signOut(store, backend);
    await signIn(store, backend, 'token-b', OTHER);

    expect(store.user()).toEqual(OTHER);
    const read = firstValueFrom(TestBed.inject(HttpClient).get('/api/v1/workspaces/'));
    const request = backend.expectOne('/api/v1/workspaces/');
    expect(request.request.headers.get('Authorization')).toBe('Bearer token-b');
    request.flush({ next: null, previous: null, results: [] });
    await expect(read).resolves.toBeDefined();
  });

  it('signIn waits while a refresh holds the session lock', async () => {
    const { store, backend } = setup();
    await signIn(store, backend, 'token-a');
    const locks = TestBed.inject(SESSION_LOCK_MANAGER);
    expect(locks).toBeInstanceOf(FakeLockManager);

    const refreshed = store.refreshAccessToken('token-a');
    const signedIn = signIn(store, backend, 'token-b', OTHER);
    await settle();
    (await expectRequest(backend, '/api/v1/auth/refresh/')).flush(accessToken('token-a2'));
    await refreshed;
    await signedIn;

    expect(store.accessToken()).toBe('token-b');
  });

  it('expectRequest fails when the request never comes or comes twice', async () => {
    const { backend } = setup();
    const http = TestBed.inject(HttpClient);

    await expect(expectRequest(backend, '/api/v1/missing/', 3)).rejects.toThrow(/missing/);
    http.get('/api/v1/twice/').subscribe();
    http.get('/api/v1/twice/').subscribe();
    await expect(expectRequest(backend, '/api/v1/twice/')).rejects.toThrow(/found 2/);
  });
});
