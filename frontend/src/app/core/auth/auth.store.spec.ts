import { HttpClient } from '@angular/common/http';
import { HttpTestingController } from '@angular/common/http/testing';
import { EnvironmentInjector, createEnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';

import { AuthApi } from '../http/auth-api';
import { ApiUrl } from '../http/api-url';
import {
  TEST_USER,
  accessToken,
  loginResponse,
  problemBody,
  signIn,
} from '../testing/auth-fixtures';
import { expectRequest, provideApiTesting, settle } from '../testing/http-testing';
import { FakeChannelHub, FakeLockManager } from '../testing/session-fakes';
import { AuthStore, type SessionEndCause } from './auth.store';
import { SESSION_LOCK_NAME, SessionSync } from './session-sync';

const unauthorized = { status: 401, statusText: 'Unauthorized' };

function setup(options: { hub?: FakeChannelHub; locks?: FakeLockManager } = {}) {
  TestBed.configureTestingModule({ providers: provideApiTesting(options) });
  const store = TestBed.inject(AuthStore);
  const ended: SessionEndCause[] = [];
  store.sessionEnded$.subscribe((cause) => ended.push(cause));
  return { store, backend: TestBed.inject(HttpTestingController), ended };
}

describe('AuthStore', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  describe('restoreSession', () => {
    it('restores the session through a silent refresh with the CSRF header', async () => {
      const { store, backend } = setup();

      const restored = store.restoreSession();
      expect(store.status()).toBe('restoring');
      expect(store.restoreSession()).toBe(restored);
      await settle();
      const refresh = backend.expectOne('/api/v1/auth/refresh/');
      expect(refresh.request.method).toBe('POST');
      expect(refresh.request.headers.get('X-Lattice-CSRF')).toBe('1');
      refresh.flush(accessToken('token-1'));
      await settle();
      const me = backend.expectOne('/api/v1/auth/me/');
      expect(me.request.headers.get('Authorization')).toBe('Bearer token-1');
      me.flush(TEST_USER);
      await store.whenRestored();

      expect(store.status()).toBe('authenticated');
      expect(store.isAuthenticated()).toBe(true);
      expect(store.isVerified()).toBe(true);
      expect(store.user()).toEqual(TEST_USER);
      expect(store.accessToken()).toBe('token-1');
      expect(store.accessExpiresAt()).toBe('2026-11-26T12:15:00Z');
    });

    it('starts signed out when there is no usable refresh cookie', async () => {
      const { store, backend, ended } = setup();

      const restored = store.restoreSession();
      await settle();
      backend
        .expectOne('/api/v1/auth/refresh/')
        .flush(problemBody('AUTHENTICATION_FAILED', 401), unauthorized);
      await restored;

      expect(store.status()).toBe('anonymous');
      expect(store.accessToken()).toBeNull();
      expect(ended).toEqual([]);
    });

    it('starts signed out when the server is unavailable', async () => {
      const { store, backend } = setup();

      const restored = store.restoreSession();
      await settle();
      backend
        .expectOne('/api/v1/auth/refresh/')
        .flush(problemBody('SERVICE_UNAVAILABLE', 503), { status: 503, statusText: 'Unavailable' });
      await restored;

      expect(store.status()).toBe('anonymous');
    });

    it('drops the token when the profile cannot be loaded', async () => {
      const { store, backend } = setup();

      const restored = store.restoreSession();
      await settle();
      backend.expectOne('/api/v1/auth/refresh/').flush(accessToken('token-1'));
      await settle();
      backend
        .expectOne('/api/v1/auth/me/')
        .flush(problemBody('INTERNAL_ERROR', 500), { status: 500, statusText: 'Error' });
      await restored;

      expect(store.status()).toBe('anonymous');
      expect(store.accessToken()).toBeNull();
    });

    it('starts signed out when /auth/me returns a malformed user', async () => {
      const { store, backend } = setup();

      const restored = store.restoreSession();
      await settle();
      backend.expectOne('/api/v1/auth/refresh/').flush(accessToken('token-1'));
      await settle();
      backend.expectOne('/api/v1/auth/me/').flush({ id: 7, display_name: null });
      await restored;

      expect(store.status()).toBe('anonymous');
      expect(store.user()).toBeNull();
      expect(store.accessToken()).toBeNull();
    });

    it('starts signed out when the refresh returns no usable token', async () => {
      const { store, backend } = setup();

      const restored = store.restoreSession();
      await settle();
      backend.expectOne('/api/v1/auth/refresh/').flush({ access: null });
      await restored;

      expect(store.status()).toBe('anonymous');
      expect(store.accessToken()).toBeNull();
    });

    it('resolves whenRestored immediately before any restore started', async () => {
      const { store } = setup();

      await expect(store.whenRestored()).resolves.toBeUndefined();
      expect(store.status()).toBe('unknown');
      expect(store.pendingRefresh()).toBeNull();
    });
  });

  it('never writes the access token to any storage', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const cookie = vi.spyOn(document, 'cookie', 'set');
    const { store, backend } = setup();

    const restored = store.restoreSession();
    await settle();
    backend.expectOne('/api/v1/auth/refresh/').flush(accessToken('secret-restore'));
    await settle();
    backend.expectOne('/api/v1/auth/me/').flush(TEST_USER);
    await restored;
    await signIn(store, backend, 'secret-login');
    const changed = store.changePassword({ current_password: 'old', new_password: 'new' });
    (await expectRequest(backend, '/api/v1/auth/password/change/')).flush(
      accessToken('secret-change'),
    );
    await changed;
    const rotated = store.refreshAccessToken('secret-change');
    await settle();
    backend.expectOne('/api/v1/auth/refresh/').flush(accessToken('secret-rotated'));
    await rotated;

    expect(store.accessToken()).toBe('secret-rotated');
    expect(setItem).not.toHaveBeenCalled();
    expect(cookie).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain('secret');
    setItem.mockRestore();
    cookie.mockRestore();
  });

  it('login starts the session and tells the other tabs', async () => {
    const hub = new FakeChannelHub();
    const { store, backend } = setup({ hub });

    const user = store.login({ email: TEST_USER.email, password: 'pw' });
    const request = backend.expectOne('/api/v1/auth/login/');
    expect(request.request.body).toEqual({ email: TEST_USER.email, password: 'pw' });
    expect(request.request.headers.has('Authorization')).toBe(false);
    request.flush(loginResponse('token-1'));

    await expect(user).resolves.toEqual(TEST_USER);
    expect(store.status()).toBe('authenticated');
    expect(hub.sent).toEqual([
      {
        kind: 'signed-in',
        access: 'token-1',
        accessExpiresAt: '2026-11-26T12:15:00Z',
        user: TEST_USER,
        generation: 1,
      },
    ]);
  });

  it('a failed login leaves the store signed out', async () => {
    const { store, backend } = setup();

    const attempt = store.login({ email: TEST_USER.email, password: 'wrong' });
    backend
      .expectOne('/api/v1/auth/login/')
      .flush(problemBody('INVALID_CREDENTIALS', 401), unauthorized);

    await expect(attempt).rejects.toMatchObject({ reason: 'INVALID_CREDENTIALS' });
    expect(store.isAuthenticated()).toBe(false);
    backend.expectNone('/api/v1/auth/refresh/');
  });

  it('logout ends the session locally and on the server', async () => {
    const hub = new FakeChannelHub();
    const { store, backend, ended } = setup({ hub });
    await signIn(store, backend);

    const done = store.logout();
    const request = backend.expectOne('/api/v1/auth/logout/');
    expect(request.request.headers.get('X-Lattice-CSRF')).toBe('1');
    expect(request.request.headers.has('Authorization')).toBe(false);
    request.flush(null, { status: 204, statusText: 'No Content' });
    await done;

    expect(store.status()).toBe('anonymous');
    expect(store.accessToken()).toBeNull();
    expect(ended).toEqual(['logout']);
    expect(hub.sent.at(-1)).toEqual({ kind: 'signed-out', generation: 2 });
  });

  it('logout ends the local session even when the server call fails', async () => {
    const { store, backend } = setup();
    await signIn(store, backend);

    const done = store.logout();
    backend
      .expectOne('/api/v1/auth/logout/')
      .flush(problemBody('CSRF_FAILED', 403), { status: 403, statusText: 'Forbidden' });

    await expect(done).rejects.toMatchObject({ reason: 'CSRF_FAILED' });
    expect(store.status()).toBe('anonymous');
  });

  it('register, resend and reset request are plain calls', async () => {
    const { store, backend } = setup();

    const registered = store.register({
      email: 'new@example.com',
      display_name: 'New',
      password: 'pw',
    });
    backend
      .expectOne('/api/v1/auth/register/')
      .flush({ detail: 'ok' }, { status: 202, statusText: 'Accepted' });
    await registered;
    const reset = store.requestPasswordReset({ email: 'new@example.com' });
    backend
      .expectOne('/api/v1/auth/password-reset/request/')
      .flush({ detail: 'ok' }, { status: 202, statusText: 'Accepted' });
    await reset;
    await signIn(store, backend);
    const resent = store.resendVerification();
    backend
      .expectOne('/api/v1/auth/verify-email/resend/')
      .flush({ detail: 'ok' }, { status: 202, statusText: 'Accepted' });
    await resent;

    expect(store.status()).toBe('authenticated');
  });

  it('verifyEmail updates the signed-in user it verified', async () => {
    const { store, backend } = setup();
    await signIn(store, backend, 'token-1', { ...TEST_USER, is_email_verified: false });
    expect(store.isVerified()).toBe(false);

    const verified = store.verifyEmail('email-token');
    const request = backend.expectOne('/api/v1/auth/verify-email/');
    expect(request.request.body).toEqual({ token: 'email-token' });
    request.flush(TEST_USER);
    await verified;
    expect(store.isVerified()).toBe(true);

    const other = store.verifyEmail('other-token');
    backend
      .expectOne('/api/v1/auth/verify-email/')
      .flush({ ...TEST_USER, id: 'someone-else', display_name: 'Other' });
    await expect(other).resolves.toMatchObject({ id: 'someone-else' });
    expect(store.user()?.display_name).toBe('Ada');
  });

  it('confirmPasswordReset ends a local session because the server ended them all', async () => {
    const { store, backend, ended } = setup();

    const anonymousReset = store.confirmPasswordReset({ token: 't', new_password: 'n' });
    backend
      .expectOne('/api/v1/auth/password-reset/confirm/')
      .flush(null, { status: 204, statusText: 'No Content' });
    await anonymousReset;
    expect(ended).toEqual([]);

    await signIn(store, backend);
    const reset = store.confirmPasswordReset({ token: 't', new_password: 'n' });
    backend
      .expectOne('/api/v1/auth/password-reset/confirm/')
      .flush(null, { status: 204, statusText: 'No Content' });
    await reset;

    expect(store.status()).toBe('anonymous');
    expect(ended).toEqual(['logout']);
  });

  it('changePassword adopts the new session token and shares it', async () => {
    const hub = new FakeChannelHub();
    const { store, backend } = setup({ hub });
    await signIn(store, backend);

    const changed = store.changePassword({ current_password: 'old', new_password: 'new' });
    (await expectRequest(backend, '/api/v1/auth/password/change/')).flush(accessToken('token-2'));
    await changed;

    expect(store.accessToken()).toBe('token-2');
    expect(hub.sent.at(-1)).toEqual({
      kind: 'token',
      access: 'token-2',
      accessExpiresAt: '2026-11-26T12:15:00Z',
      user: TEST_USER,
      generation: 2,
    });
  });

  it('updateProfile stores the returned user', async () => {
    const { store, backend } = setup();
    await signIn(store, backend);

    const updated = store.updateProfile({ display_name: 'Ada L.' });
    backend.expectOne('/api/v1/auth/me/').flush({ ...TEST_USER, display_name: 'Ada L.' });
    await updated;

    expect(store.user()?.display_name).toBe('Ada L.');
  });

  it('rejects a malformed login response and stays signed out', async () => {
    const hub = new FakeChannelHub();
    const { store, backend } = setup({ hub });

    const attempt = store.login({ email: TEST_USER.email, password: 'pw' });
    backend
      .expectOne('/api/v1/auth/login/')
      .flush({ access: 'token-1', access_expires_at: 'later', user: { id: 'u', email: 5 } });

    await expect(attempt).rejects.toMatchObject({ reason: 'UNEXPECTED_RESPONSE' });
    expect(store.status()).toBe('unknown');
    expect(store.user()).toBeNull();
    expect(store.accessToken()).toBeNull();
    expect(hub.sent).toEqual([]);
  });

  it('keeps the current user when a profile or verification response is malformed', async () => {
    const { store, backend } = setup();
    await signIn(store, backend);

    const updated = store.updateProfile({ display_name: 'Ada L.' });
    backend.expectOne('/api/v1/auth/me/').flush({ ...TEST_USER, display_name: ['Ada L.'] });
    await expect(updated).rejects.toMatchObject({ reason: 'UNEXPECTED_RESPONSE' });
    const verified = store.verifyEmail('email-token');
    backend.expectOne('/api/v1/auth/verify-email/').flush({ ...TEST_USER, is_email_verified: 1 });
    await expect(verified).rejects.toMatchObject({ reason: 'UNEXPECTED_RESPONSE' });
    const changed = store.changePassword({ current_password: 'o', new_password: 'n' });
    (await expectRequest(backend, '/api/v1/auth/password/change/')).flush({ access: '' });
    await expect(changed).rejects.toMatchObject({ reason: 'UNEXPECTED_RESPONSE' });

    expect(store.user()).toEqual(TEST_USER);
    expect(store.accessToken()).toBe('token-1');
    expect(store.status()).toBe('authenticated');
  });

  describe('refreshAccessToken', () => {
    it('shares one refresh between concurrent callers', async () => {
      const { store, backend } = setup();
      await signIn(store, backend);

      const calls = [store.refreshAccessToken('token-1'), store.refreshAccessToken('token-1')];
      expect(store.pendingRefresh()).not.toBeNull();
      await settle();
      backend.expectOne('/api/v1/auth/refresh/').flush(accessToken('token-2'));

      await expect(Promise.all(calls)).resolves.toEqual(['token-2', 'token-2']);
      expect(store.pendingRefresh()).toBeNull();
    });

    it('returns the current token without rotating when it is newer than the stale one', async () => {
      const { store, backend } = setup();
      await signIn(store, backend, 'token-5');

      await expect(store.refreshAccessToken('token-4')).resolves.toBe('token-5');
      backend.expectNone('/api/v1/auth/refresh/');
    });

    it('a rejected refresh ends the session, tells the other tabs and reports expiry', async () => {
      const hub = new FakeChannelHub();
      const { store, backend, ended } = setup({ hub });
      await signIn(store, backend);

      const refreshed = store.refreshAccessToken('token-1');
      const pending = store.pendingRefresh();
      await settle();
      backend
        .expectOne('/api/v1/auth/refresh/')
        .flush(problemBody('CSRF_FAILED', 403), { status: 403, statusText: 'Forbidden' });

      await expect(refreshed).resolves.toBeNull();
      await expect(pending).resolves.toBeUndefined();
      expect(store.status()).toBe('anonymous');
      expect(store.user()).toBeNull();
      expect(store.accessToken()).toBeNull();
      expect(ended).toEqual(['expired']);
      expect(hub.sent.at(-1)).toEqual({ kind: 'signed-out', generation: 2 });
    });

    it('a transient refresh failure keeps the session and rethrows', async () => {
      const { store, backend, ended } = setup();
      await signIn(store, backend);

      const refreshed = store.refreshAccessToken('token-1');
      const pending = store.pendingRefresh();
      await settle();
      backend
        .expectOne('/api/v1/auth/refresh/')
        .flush(problemBody('SERVICE_UNAVAILABLE', 503), { status: 503, statusText: 'Unavailable' });

      await expect(refreshed).rejects.toMatchObject({ reason: 'SERVICE_UNAVAILABLE' });
      await expect(pending).resolves.toBeUndefined();
      expect(store.status()).toBe('authenticated');
      expect(store.accessToken()).toBe('token-1');
      expect(ended).toEqual([]);
    });

    it('a malformed refresh response ends the session safely', async () => {
      const hub = new FakeChannelHub();
      const { store, backend, ended } = setup({ hub });
      await signIn(store, backend);

      const refreshed = store.refreshAccessToken('token-1');
      await settle();
      backend.expectOne('/api/v1/auth/refresh/').flush({ access: 42 });

      await expect(refreshed).resolves.toBeNull();
      expect(store.status()).toBe('anonymous');
      expect(store.accessToken()).toBeNull();
      expect(ended).toEqual(['expired']);
      expect(hub.sent.at(-1)).toEqual({ kind: 'signed-out', generation: 2 });
    });
  });

  describe('messages from other tabs', () => {
    it('adopts a sign-in, a rotated token and a sign-out', async () => {
      const hub = new FakeChannelHub();
      const { store, ended } = setup({ hub });

      hub.inject({ kind: 'token', access: 'ignored', accessExpiresAt: 'later', user: TEST_USER });
      hub.inject({
        kind: 'signed-in',
        access: 'forged',
        accessExpiresAt: 'later',
        user: { ...TEST_USER, avatar_url: 'javascript:alert(1)' },
      });
      await settle();
      expect(store.accessToken()).toBeNull();
      expect(store.user()).toBeNull();

      hub.inject({
        kind: 'signed-in',
        access: 'token-1',
        accessExpiresAt: 'later',
        user: TEST_USER,
      });
      await settle();
      expect(store.status()).toBe('authenticated');
      expect(store.user()).toEqual(TEST_USER);

      // A token without the account it belongs to is never installed.
      hub.inject({ kind: 'token', access: 'unbound', accessExpiresAt: 'later' });
      hub.inject({ kind: 'token', access: 'token-2', accessExpiresAt: 'later', user: TEST_USER });
      await settle();
      expect(store.accessToken()).toBe('token-2');
      expect(store.user()).toEqual(TEST_USER);

      // A token of another account switches the session instead of joining this one.
      const other = { ...TEST_USER, id: 'user-b', email: 'bob@example.com' };
      const epoch = store.sessionEpoch();
      hub.inject({ kind: 'token', access: 'token-b', accessExpiresAt: 'later', user: other });
      await settle();
      expect(store.user()).toEqual(other);
      expect(store.accessToken()).toBe('token-b');
      expect(store.sessionEpoch()).toBe(epoch + 1);

      hub.inject({ kind: 'signed-out' });
      await settle();
      expect(store.status()).toBe('anonymous');
      expect(ended).toEqual(['remote']);
    });

    it('stops listening when the store is destroyed', async () => {
      const hub = new FakeChannelHub();
      const { store } = setup({ hub });
      let completed = false;
      store.sessionEnded$.subscribe({ complete: () => (completed = true) });

      TestBed.resetTestingModule();
      hub.inject({
        kind: 'signed-in',
        access: 'token-1',
        accessExpiresAt: 'later',
        user: TEST_USER,
      });
      await settle();

      expect(completed).toBe(true);
      expect(store.status()).toBe('unknown');
      TestBed.configureTestingModule({ providers: provideApiTesting() });
    });
  });
});

describe('cross-tab refresh', () => {
  // Fixture tokens expire at 2026-11-26T12:15:00Z; tabs only adopt tokens that are still valid.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-26T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  interface Tab {
    readonly injector: EnvironmentInjector;
    readonly store: AuthStore;
    readonly http: HttpClient;
    readonly backend: HttpTestingController;
  }

  function openTab(locks: FakeLockManager, hub: FakeChannelHub): Tab {
    const injector = createEnvironmentInjector(
      [...provideApiTesting({ locks, hub }), AuthStore, SessionSync, AuthApi, ApiUrl],
      TestBed.inject(EnvironmentInjector),
    );
    return {
      injector,
      store: injector.get(AuthStore),
      http: injector.get(HttpClient),
      backend: injector.get(HttpTestingController),
    };
  }

  it('two tabs hit by 401 at the same time rotate the refresh token once', async () => {
    const locks = new FakeLockManager();
    const hub = new FakeChannelHub();
    const first = openTab(locks, hub);
    const second = openTab(locks, hub);

    await signIn(first.store, first.backend, 'token-1');
    await settle();
    expect(second.store.accessToken()).toBe('token-1');
    expect(second.store.user()).toEqual(TEST_USER);

    const results = [first, second].map((tab) =>
      firstValueFrom(tab.http.get('/api/v1/workspaces/')),
    );
    for (const tab of [first, second]) {
      tab.backend
        .expectOne('/api/v1/workspaces/')
        .flush(problemBody('AUTHENTICATION_FAILED', 401), unauthorized);
    }
    await settle();

    const rotations = [first, second].flatMap((tab) => tab.backend.match('/api/v1/auth/refresh/'));
    expect(rotations).toHaveLength(1);
    rotations[0]?.flush(accessToken('token-2'));
    await settle(30);

    for (const tab of [first, second]) {
      tab.backend.expectNone('/api/v1/auth/refresh/');
      const retried = tab.backend.expectOne('/api/v1/workspaces/');
      expect(retried.request.headers.get('Authorization')).toBe('Bearer token-2');
      retried.flush({ next: null, previous: null, results: [] });
      expect(tab.store.accessToken()).toBe('token-2');
    }
    await Promise.all(results);
    // One grant for the login, one per tab for the refresh.
    expect(locks.grantCount(SESSION_LOCK_NAME)).toBe(3);

    for (const tab of [first, second]) {
      tab.backend.verify();
      tab.injector.destroy();
    }
  });

  it('a tab granted the lock before the new token reaches it does not rotate again', async () => {
    const locks = new FakeLockManager();
    const hub = new FakeChannelHub();
    const first = openTab(locks, hub);
    const second = openTab(locks, hub);
    await signIn(first.store, first.backend, 'token-1');
    await settle();
    expect(second.store.accessToken()).toBe('token-1');

    // The second tab is busy: messages reach it only after the first tab released the lock.
    hub.pause();
    const refreshed = [first, second].map((tab) => tab.store.refreshAccessToken('token-1'));
    await settle();
    first.backend.expectOne('/api/v1/auth/refresh/').flush(accessToken('token-2'));
    await settle(30);
    expect(locks.grantCount(SESSION_LOCK_NAME)).toBe(3);
    second.backend.expectNone('/api/v1/auth/refresh/');

    hub.resume();
    await expect(Promise.all(refreshed)).resolves.toEqual(['token-2', 'token-2']);
    for (const tab of [first, second]) {
      tab.backend.expectNone('/api/v1/auth/refresh/');
      expect(tab.store.accessToken()).toBe('token-2');
      tab.backend.verify();
      tab.injector.destroy();
    }
  });

  it('a tab restoring while another rotates adopts that rotation', async () => {
    const locks = new FakeLockManager();
    const hub = new FakeChannelHub();
    const first = openTab(locks, hub);
    await signIn(first.store, first.backend, 'token-1');
    const second = openTab(locks, hub);
    await settle();

    hub.pause();
    const refreshed = first.store.refreshAccessToken('token-1');
    await settle();
    const restored = second.store.restoreSession();
    await settle();
    first.backend.expectOne('/api/v1/auth/refresh/').flush(accessToken('token-2'));
    await refreshed;
    await settle(30);
    second.backend.expectNone('/api/v1/auth/refresh/');

    hub.resume();
    // The hand-over carries the account; the tab only confirms it with the server.
    const me = await expectRequest(second.backend, '/api/v1/auth/me/');
    expect(me.request.headers.get('Authorization')).toBe('Bearer token-2');
    me.flush(TEST_USER);
    await restored;

    expect(second.store.status()).toBe('authenticated');
    expect(second.store.user()).toEqual(TEST_USER);
    expect(second.store.accessToken()).toBe('token-2');
    for (const tab of [first, second]) {
      tab.backend.verify();
      tab.injector.destroy();
    }
  });

  it('a tab whose refresh is rejected signs every tab out', async () => {
    const locks = new FakeLockManager();
    const hub = new FakeChannelHub();
    const first = openTab(locks, hub);
    const second = openTab(locks, hub);
    await signIn(first.store, first.backend, 'token-1');
    await settle();

    const refreshed = first.store.refreshAccessToken('token-1');
    await settle();
    first.backend
      .expectOne('/api/v1/auth/refresh/')
      .flush(problemBody('AUTHENTICATION_FAILED', 401), unauthorized);
    await refreshed;
    await settle();

    expect(first.store.status()).toBe('anonymous');
    expect(second.store.status()).toBe('anonymous');
    expect(second.store.accessToken()).toBeNull();
    for (const tab of [first, second]) {
      tab.injector.destroy();
    }
  });
});
