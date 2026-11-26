import { HttpClient } from '@angular/common/http';
import { HttpTestingController } from '@angular/common/http/testing';
import { EnvironmentInjector, createEnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';

import { ApiUrl } from '../http/api-url';
import { AuthApi } from '../http/auth-api';
import {
  TEST_USER,
  accessToken,
  loginResponse,
  problemBody,
  signIn,
} from '../testing/auth-fixtures';
import { expectRequest, provideApiTesting, settle } from '../testing/http-testing';
import { FakeChannelHub, FakeLockManager } from '../testing/session-fakes';
import { AuthStore } from './auth.store';
import { SessionSync } from './session-sync';

const OTHER_USER = { ...TEST_USER, id: 'user-b', email: 'bob@example.com', display_name: 'Bob' };
const unauthorized = { status: 401, statusText: 'Unauthorized' };

async function switchAccount(store: AuthStore, backend: HttpTestingController): Promise<void> {
  const out = store.logout();
  await settle();
  backend.expectOne('/api/v1/auth/logout/').flush(null, { status: 204, statusText: 'No Content' });
  await out;
  const login = store.login({ email: OTHER_USER.email, password: 'pw' });
  await settle();
  backend.expectOne('/api/v1/auth/login/').flush(loginResponse('token-b', OTHER_USER));
  await login;
}

describe('session boundaries', () => {
  function setup(options: { hub?: FakeChannelHub } = {}) {
    TestBed.configureTestingModule({ providers: provideApiTesting(options) });
    return {
      http: TestBed.inject(HttpClient),
      store: TestBed.inject(AuthStore),
      backend: TestBed.inject(HttpTestingController),
    };
  }

  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('drops the 401 retry of a request that belongs to the previous account', async () => {
    const { store, backend } = setup();
    await signIn(store, backend, 'token-a');

    const patch = store.updateProfile({ display_name: 'Ada L.' }).catch((e: unknown) => e);
    const pending = backend.expectOne('/api/v1/auth/me/');
    await switchAccount(store, backend);
    pending.flush(problemBody('AUTHENTICATION_FAILED', 401), unauthorized);
    await settle();

    backend.expectNone('/api/v1/auth/refresh/');
    backend.expectNone('/api/v1/auth/me/');
    await expect(patch).resolves.toMatchObject({ reason: 'SESSION_CHANGED' });
    expect(store.user()).toEqual(OTHER_USER);
    expect(store.accessToken()).toBe('token-b');
  });

  it('discards a late success that belongs to the previous account', async () => {
    const { http, store, backend } = setup();
    await signIn(store, backend, 'token-a');

    const read = firstValueFrom(http.get('/api/v1/workspaces/')).catch((e: unknown) => e);
    const patch = store.updateProfile({ display_name: 'Ada L.' }).catch((e: unknown) => e);
    const pendingRead = backend.expectOne('/api/v1/workspaces/');
    const pendingPatch = backend.expectOne('/api/v1/auth/me/');
    await switchAccount(store, backend);
    pendingRead.flush({ next: null, previous: null, results: [] });
    pendingPatch.flush({ ...TEST_USER, display_name: 'Ada L.' });

    await expect(read).resolves.toMatchObject({ reason: 'SESSION_CHANGED' });
    await expect(patch).resolves.toMatchObject({ reason: 'SESSION_CHANGED' });
    expect(store.user()).toEqual(OTHER_USER);
  });

  it('a late restore does not overwrite a session adopted from another tab', async () => {
    const hub = new FakeChannelHub();
    const { store, backend } = setup({ hub });

    const restored = store.restoreSession();
    await settle();
    backend.expectOne('/api/v1/auth/refresh/').flush(accessToken('token-a'));
    await settle();
    const me = backend.expectOne('/api/v1/auth/me/');
    hub.inject({
      kind: 'signed-in',
      access: 'token-b',
      accessExpiresAt: 'later',
      user: OTHER_USER,
    });
    await settle();
    me.flush(TEST_USER);
    await restored;

    expect(store.status()).toBe('authenticated');
    expect(store.user()).toEqual(OTHER_USER);
    expect(store.accessToken()).toBe('token-b');
  });

  it('a refresh that finishes after a sign-out does not bring the token back', async () => {
    const hub = new FakeChannelHub();
    const { store, backend } = setup({ hub });
    await signIn(store, backend, 'token-a');

    const refreshed = store.refreshAccessToken('token-a');
    await settle();
    const refresh = backend.expectOne('/api/v1/auth/refresh/');
    hub.inject({ kind: 'signed-out' });
    await settle();
    refresh.flush(accessToken('token-late'));

    await expect(refreshed).resolves.toBeNull();
    expect(store.status()).toBe('anonymous');
    expect(store.accessToken()).toBeNull();
  });
});

describe('cross-tab session coordination', () => {
  interface Tab {
    readonly injector: EnvironmentInjector;
    readonly store: AuthStore;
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
      backend: injector.get(HttpTestingController),
    };
  }

  async function restore(tab: Tab, access: string): Promise<void> {
    const done = tab.store.restoreSession();
    (await expectRequest(tab.backend, '/api/v1/auth/refresh/')).flush(accessToken(access));
    (await expectRequest(tab.backend, '/api/v1/auth/me/')).flush(TEST_USER);
    await done;
    await settle();
  }

  it('restored tabs hit by 401 with the current token rotate exactly once and retry with it', async () => {
    const locks = new FakeLockManager();
    const hub = new FakeChannelHub();
    const original = openTab(locks, hub);
    await signIn(original.store, original.backend, 'token-a');
    const second = openTab(locks, hub);
    await restore(second, 'token-b');
    original.injector.destroy();
    const reloaded = openTab(locks, hub);
    await restore(reloaded, 'token-c');
    expect(second.store.accessToken()).toBe('token-c');

    const tabs = [reloaded, second];
    const reads = tabs.map((tab) =>
      firstValueFrom(tab.injector.get(HttpClient).get('/api/v1/workspaces/')),
    );
    for (const tab of tabs) {
      const request = tab.backend.expectOne('/api/v1/workspaces/');
      expect(request.request.headers.get('Authorization')).toBe('Bearer token-c');
      request.flush(problemBody('AUTHENTICATION_FAILED', 401), unauthorized);
    }
    await settle(30);

    const rotations = tabs.flatMap((tab) => tab.backend.match('/api/v1/auth/refresh/'));
    expect(rotations).toHaveLength(1);
    rotations[0]?.flush(accessToken('token-d'));
    await settle(40);
    for (const tab of tabs) {
      tab.backend.expectNone('/api/v1/auth/refresh/');
      const retried = tab.backend.expectOne('/api/v1/workspaces/');
      expect(retried.request.headers.get('Authorization')).toBe('Bearer token-d');
      retried.flush({ next: null, previous: null, results: [] });
    }
    await expect(Promise.all(reads)).resolves.toHaveLength(2);
    for (const tab of tabs) {
      tab.injector.destroy();
    }
  });

  it('a login waits for a refresh another tab is running', async () => {
    const locks = new FakeLockManager();
    const hub = new FakeChannelHub();
    const first = openTab(locks, hub);
    const second = openTab(locks, hub);
    await signIn(first.store, first.backend, 'token-a');
    await settle();

    const refreshed = first.store.refreshAccessToken('token-a');
    await settle();
    const refresh = first.backend.expectOne('/api/v1/auth/refresh/');
    const login = second.store.login({ email: OTHER_USER.email, password: 'pw' });
    await settle();
    second.backend.expectNone('/api/v1/auth/login/');

    refresh.flush(accessToken('token-a2'));
    await refreshed;
    await settle();
    second.backend.expectOne('/api/v1/auth/login/').flush(loginResponse('token-b', OTHER_USER));
    await login;
    await settle();

    expect(first.store.user()).toEqual(OTHER_USER);
    expect(first.store.accessToken()).toBe('token-b');
    for (const tab of [first, second]) {
      tab.injector.destroy();
    }
  });

  it('verifying the email in one tab updates the other tab of the same account', async () => {
    const locks = new FakeLockManager();
    const hub = new FakeChannelHub();
    const first = openTab(locks, hub);
    const second = openTab(locks, hub);
    const unverified = { ...TEST_USER, is_email_verified: false };
    await signIn(first.store, first.backend, 'token-a', unverified);
    await settle();
    expect(second.store.isVerified()).toBe(false);

    const verified = second.store.verifyEmail('email-token');
    second.backend.expectOne('/api/v1/auth/verify-email/').flush(TEST_USER);
    await verified;
    await settle();

    const refetch = first.backend.expectOne('/api/v1/auth/me/');
    expect(refetch.request.headers.get('Authorization')).toBe('Bearer token-a');
    refetch.flush(TEST_USER);
    await settle();
    expect(first.store.isVerified()).toBe(true);
    expect(second.store.isVerified()).toBe(true);
    for (const tab of [first, second]) {
      tab.backend.verify();
      tab.injector.destroy();
    }
  });

  it('a verification for another account is ignored', async () => {
    const locks = new FakeLockManager();
    const hub = new FakeChannelHub();
    const first = openTab(locks, hub);
    await signIn(first.store, first.backend, 'token-a', { ...TEST_USER, is_email_verified: false });

    hub.inject({ kind: 'profile-changed', userId: 'someone-else' });
    await settle();

    first.backend.expectNone('/api/v1/auth/me/');
    first.injector.destroy();
  });
});
