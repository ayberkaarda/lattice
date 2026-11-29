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
import { FakeChannelHub, type FakeLockClient, FakeLockManager } from '../testing/session-fakes';
import { AuthStore } from './auth.store';
import { SESSION_HANDOVER_TIMEOUT_MS, SESSION_LOCK_MANAGER, SessionSync } from './session-sync';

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
    // The adopted session is confirmed with the server before the start-up ends.
    const confirm = await expectRequest(backend, '/api/v1/auth/me/');
    expect(confirm.request.headers.get('Authorization')).toBe('Bearer token-b');
    confirm.flush(OTHER_USER);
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
    readonly backend: HttpTestingController;
  }

  function openTab(
    locks: FakeLockManager,
    hub: FakeChannelHub,
    options: { client?: FakeLockClient; timeoutMs?: number } = {},
  ): Tab {
    const injector = createEnvironmentInjector(
      [
        ...provideApiTesting({ locks, hub }),
        { provide: SESSION_LOCK_MANAGER, useValue: options.client ?? locks },
        { provide: SESSION_HANDOVER_TIMEOUT_MS, useValue: options.timeoutMs ?? 60_000 },
        AuthStore,
        SessionSync,
        AuthApi,
        ApiUrl,
      ],
      TestBed.inject(EnvironmentInjector),
    );
    return {
      injector,
      store: injector.get(AuthStore),
      backend: injector.get(HttpTestingController),
    };
  }

  /** Restores a tab that opens next to signed-in tabs: it adopts their session and confirms it. */
  async function restore(tab: Tab): Promise<void> {
    const done = tab.store.restoreSession();
    (await expectRequest(tab.backend, '/api/v1/auth/me/')).flush(TEST_USER);
    await done;
    await settle();
    tab.backend.expectNone('/api/v1/auth/refresh/');
  }

  it('restored tabs hit by 401 with the current token rotate exactly once and retry with it', async () => {
    const locks = new FakeLockManager();
    const hub = new FakeChannelHub();
    const original = openTab(locks, hub);
    await signIn(original.store, original.backend, 'token-a');
    const second = openTab(locks, hub);
    await restore(second);
    original.injector.destroy();
    const reloaded = openTab(locks, hub);
    await restore(reloaded);
    for (const tab of [second, reloaded]) {
      expect(tab.store.user()).toEqual(TEST_USER);
      expect(tab.store.accessToken()).toBe('token-a');
    }

    const tabs = [reloaded, second];
    const reads = tabs.map((tab) =>
      firstValueFrom(tab.injector.get(HttpClient).get('/api/v1/workspaces/')),
    );
    for (const tab of tabs) {
      const request = tab.backend.expectOne('/api/v1/workspaces/');
      expect(request.request.headers.get('Authorization')).toBe('Bearer token-a');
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

  describe('adopting a session at start-up', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Fixture tokens expire at 2026-11-26T12:15:00Z. */
    function setClock(iso: string): void {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(iso));
    }

    it('a new tab does not adopt a session that a password reset ended', async () => {
      setClock('2026-11-26T12:00:00Z');
      const locks = new FakeLockManager();
      const hub = new FakeChannelHub();
      const first = openTab(locks, hub);
      await signIn(first.store, first.backend, 'token-a');
      const reset = first.store.confirmPasswordReset({ token: 't', new_password: 'n' });
      (await expectRequest(first.backend, '/api/v1/auth/password-reset/confirm/')).flush(null, {
        status: 204,
        statusText: 'No Content',
      });
      await reset;

      const late = openTab(locks, hub);
      const restored = late.store.restoreSession();
      await settle(30);
      for (const pending of late.backend.match('/api/v1/auth/refresh/')) {
        pending.flush(problemBody('AUTHENTICATION_FAILED', 401), unauthorized);
      }
      await restored;

      expect(late.store.status()).toBe('anonymous');
      expect(late.store.accessToken()).toBeNull();
      for (const tab of [first, late]) {
        tab.backend.verify();
        tab.injector.destroy();
      }
    });

    it('a new tab refreshes instead of adopting an expired token', async () => {
      setClock('2026-11-26T13:00:00Z');
      const locks = new FakeLockManager();
      const hub = new FakeChannelHub();
      const first = openTab(locks, hub);
      await signIn(first.store, first.backend, 'token-a');

      const late = openTab(locks, hub);
      const restored = late.store.restoreSession();
      (await expectRequest(late.backend, '/api/v1/auth/refresh/')).flush(accessToken('token-a2'));
      (await expectRequest(late.backend, '/api/v1/auth/me/')).flush(TEST_USER);
      await restored;

      expect(late.store.status()).toBe('authenticated');
      expect(late.store.accessToken()).toBe('token-a2');
      for (const tab of [first, late]) {
        tab.backend.verify();
        tab.injector.destroy();
      }
    });

    it('a new tab confirms an adopted session with the server before start-up ends', async () => {
      setClock('2026-11-26T12:00:00Z');
      const locks = new FakeLockManager();
      const hub = new FakeChannelHub();
      const first = openTab(locks, hub);
      await signIn(first.store, first.backend, 'token-a');

      const late = openTab(locks, hub);
      let done = false;
      const restored = late.store.restoreSession().then(() => {
        done = true;
      });
      const me = await expectRequest(late.backend, '/api/v1/auth/me/');
      expect(me.request.headers.get('Authorization')).toBe('Bearer token-a');
      await settle();
      expect(done).toBe(false);
      me.flush(TEST_USER);
      await restored;

      late.backend.expectNone('/api/v1/auth/refresh/');
      expect(late.store.status()).toBe('authenticated');
      expect(late.store.accessToken()).toBe('token-a');
      for (const tab of [first, late]) {
        tab.backend.verify();
        tab.injector.destroy();
      }
    });
  });

  describe('when messages are delayed or lost', () => {
    const elapse = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      });

    it('a delayed token of the previous account does not overwrite a newer sign-in', async () => {
      const locks = new FakeLockManager();
      const hub = new FakeChannelHub();
      const first = openTab(locks, hub);
      const second = openTab(locks, hub);
      await signIn(first.store, first.backend, 'token-a');
      await settle();

      hub.pauseDeliveriesTo(1);
      const refreshed = first.store.refreshAccessToken('token-a');
      await settle();
      first.backend.expectOne('/api/v1/auth/refresh/').flush(accessToken('token-a2'));
      await refreshed;
      await settle(30);
      await signIn(second.store, second.backend, 'token-b', OTHER_USER);
      hub.resumeDeliveriesTo(1);
      await settle(30);

      for (const tab of [second, first]) {
        expect(tab.store.user()).toEqual(OTHER_USER);
        expect(tab.store.accessToken()).toBe('token-b');
      }
      for (const tab of [first, second]) {
        tab.backend.verify();
        tab.injector.destroy();
      }
    });

    it('a tab whose first snapshot already shows a newer rotation still waits for it', async () => {
      const locks = new FakeLockManager();
      const hub = new FakeChannelHub();
      const first = openTab(locks, hub);
      await signIn(first.store, first.backend, 'token-a');
      const client = locks.client();
      const releaseSnapshot = client.deferNextSnapshot();
      hub.pauseDeliveriesTo(1);
      const second = openTab(locks, hub, { client });

      const refreshed = first.store.refreshAccessToken('token-a');
      await settle();
      first.backend.expectOne('/api/v1/auth/refresh/').flush(accessToken('token-a2'));
      await refreshed;
      await settle(30);
      releaseSnapshot();
      await settle();
      const restored = second.store.restoreSession();
      await settle(30);
      second.backend.expectNone('/api/v1/auth/refresh/');

      hub.resumeDeliveriesTo(1);
      (await expectRequest(second.backend, '/api/v1/auth/me/')).flush(TEST_USER);
      await restored;
      await settle(30);

      expect(second.store.status()).toBe('authenticated');
      expect(second.store.user()).toEqual(TEST_USER);
      expect(second.store.accessToken()).toBe('token-a2');
      for (const tab of [first, second]) {
        tab.backend.expectNone('/api/v1/auth/refresh/');
        tab.backend.verify();
        tab.injector.destroy();
      }
    });

    it('after a lost hand-over the refreshed token is not paired with the old account', async () => {
      const locks = new FakeLockManager();
      const hub = new FakeChannelHub();
      const first = openTab(locks, hub);
      const second = openTab(locks, hub, { timeoutMs: 5 });
      await signIn(first.store, first.backend, 'token-a');
      await settle();

      hub.pauseDeliveriesTo(1);
      await signIn(first.store, first.backend, 'token-b', OTHER_USER);
      const refreshed = second.store.refreshAccessToken('token-a');
      await elapse(30);
      second.backend.expectOne('/api/v1/auth/refresh/').flush(accessToken('token-b2'));
      await settle();
      const me = second.backend.expectOne('/api/v1/auth/me/');
      expect(me.request.headers.get('Authorization')).toBe('Bearer token-b2');
      me.flush(OTHER_USER);

      // The pending requests of the old account must not be replayed with the new token.
      await expect(refreshed).resolves.toBeNull();
      expect(second.store.user()).toEqual(OTHER_USER);
      expect(second.store.accessToken()).toBe('token-b2');
      hub.resumeDeliveriesTo(1);
      await settle(30);
      for (const tab of [second, first]) {
        expect(tab.store.user()).toEqual(OTHER_USER);
        expect(tab.store.accessToken()).toBe('token-b2');
      }
      for (const tab of [first, second]) {
        tab.backend.verify();
        tab.injector.destroy();
      }
    });

    it('a password change is not sent while the session state is unknown', async () => {
      const locks = new FakeLockManager();
      const hub = new FakeChannelHub();
      const first = openTab(locks, hub);
      const second = openTab(locks, hub, { timeoutMs: 5 });
      await signIn(first.store, first.backend, 'token-a');
      await settle();

      hub.pauseDeliveriesTo(1);
      await signIn(first.store, first.backend, 'token-b', OTHER_USER);
      const changed = second.store
        .changePassword({ current_password: 'old', new_password: 'new' })
        .catch((e: unknown) => e);
      await elapse(30);

      second.backend.expectNone('/api/v1/auth/password/change/');
      await expect(changed).resolves.toMatchObject({ reason: 'SESSION_CHANGED' });
      for (const tab of [first, second]) {
        tab.backend.verify();
        tab.injector.destroy();
      }
    });

    it('a password change queued behind an account switch is not sent', async () => {
      const locks = new FakeLockManager();
      const hub = new FakeChannelHub();
      const first = openTab(locks, hub);
      const second = openTab(locks, hub);
      await signIn(first.store, first.backend, 'token-a');
      await settle();

      hub.pauseDeliveriesTo(1);
      await signIn(first.store, first.backend, 'token-b', OTHER_USER);
      const changed = second.store
        .changePassword({ current_password: 'old', new_password: 'new' })
        .catch((e: unknown) => e);
      await settle(30);
      second.backend.expectNone('/api/v1/auth/password/change/');
      hub.resumeDeliveriesTo(1);

      await expect(changed).resolves.toMatchObject({ reason: 'SESSION_CHANGED' });
      second.backend.expectNone('/api/v1/auth/password/change/');
      expect(second.store.user()).toEqual(OTHER_USER);
      expect(second.store.accessToken()).toBe('token-b');
      for (const tab of [first, second]) {
        tab.backend.verify();
        tab.injector.destroy();
      }
    });

    it('a logout queued behind an account switch signs every tab out consistently', async () => {
      const locks = new FakeLockManager();
      const hub = new FakeChannelHub();
      const first = openTab(locks, hub);
      const second = openTab(locks, hub);
      await signIn(first.store, first.backend, 'token-a');
      await settle();

      hub.pauseDeliveriesTo(1);
      await signIn(first.store, first.backend, 'token-b', OTHER_USER);
      const out = second.store.logout();
      (await expectRequest(second.backend, '/api/v1/auth/logout/')).flush(null, {
        status: 204,
        statusText: 'No Content',
      });
      await out;
      hub.resumeDeliveriesTo(1);
      await settle(30);

      // Logging out clears the cookie the browser shares, so no tab keeps either account.
      for (const tab of [first, second]) {
        expect(tab.store.status()).toBe('anonymous');
        expect(tab.store.accessToken()).toBeNull();
        tab.backend.verify();
        tab.injector.destroy();
      }
    });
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
