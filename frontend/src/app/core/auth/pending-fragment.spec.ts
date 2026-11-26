import { HttpTestingController } from '@angular/common/http/testing';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';

import { TEST_USER, signIn } from '../testing/auth-fixtures';
import { provideApiTesting, settle } from '../testing/http-testing';
import { authGuard, guarded, verifiedGuard } from './auth.guards';
import { AuthStore } from './auth.store';
import { PendingFragment } from './pending-fragment';

@Component({ template: 'page' })
class PageComponent {}

function setup() {
  TestBed.configureTestingModule({
    providers: [
      ...provideApiTesting(),
      provideRouter([
        { path: 'login', component: PageComponent },
        { path: 'verify-email', component: PageComponent },
        ...guarded([{ path: 'invitations/accept', component: PageComponent }], authGuard),
        ...guarded([{ path: 'workspaces/:slug', component: PageComponent }], verifiedGuard),
      ]),
    ],
  });
  return {
    router: TestBed.inject(Router),
    store: TestBed.inject(AuthStore),
    backend: TestBed.inject(HttpTestingController),
    pending: TestBed.inject(PendingFragment),
  };
}

describe('fragment secrets on the way to sign-in', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('keeps the fragment out of the return URL and hands it to the page once', async () => {
    const { router, pending } = setup();

    await router.navigateByUrl('/invitations/accept?from=mail#token=SECRET');

    expect(router.url).toBe('/login?returnUrl=%2Finvitations%2Faccept%3Ffrom%3Dmail');
    expect(router.url).not.toContain('SECRET');
    expect(pending.claim('/workspaces/team')).toBeNull();
    expect(pending.claim('/invitations/accept?other=1#x')).toBe('token=SECRET');
    expect(pending.claim('/invitations/accept')).toBeNull();
  });

  it('strips the fragment for the verified guard too', async () => {
    const { router, pending } = setup();

    await router.navigateByUrl('/workspaces/team#token=SECRET');

    expect(router.url).toBe('/login?returnUrl=%2Fworkspaces%2Fteam');
    expect(pending.claim('/workspaces/team')).toBe('token=SECRET');
  });

  it('keeps only the latest secret and survives later navigations in the tab', async () => {
    const { router, pending } = setup();

    await router.navigateByUrl('/invitations/accept#token=FIRST');
    await router.navigateByUrl('/invitations/accept#token=SECOND');
    await router.navigateByUrl('/verify-email');

    expect(pending.claim('/invitations/accept')).toBe('token=SECOND');
  });

  it('lets a page stash and claim a secret itself', () => {
    const { pending } = setup();

    pending.stash('/invitations/accept?x=1', 'token=ABC');
    pending.stash('/ignored', '');

    expect(pending.claim('/invitations/accept')).toBe('token=ABC');
    expect(pending.claim('/ignored')).toBeNull();
  });

  it('refreshes a stale unverified profile before sending the user to verification', async () => {
    const { router, store, backend } = setup();
    await signIn(store, backend, 'token-a', { ...TEST_USER, is_email_verified: false });

    const navigation = router.navigateByUrl('/workspaces/team');
    await settle();
    backend.expectOne('/api/v1/auth/me/').flush(TEST_USER);
    await navigation;

    expect(router.url).toBe('/workspaces/team');
  });

  it('still sends a user who is really unverified to the verification page', async () => {
    const { router, store, backend } = setup();
    await signIn(store, backend, 'token-a', { ...TEST_USER, is_email_verified: false });

    const navigation = router.navigateByUrl('/workspaces/team');
    await settle();
    backend.expectOne('/api/v1/auth/me/').flush({ ...TEST_USER, is_email_verified: false });
    await navigation;

    expect(router.url).toBe('/verify-email');
  });
});

describe('AuthStore.reloadProfile', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('refetches the user of the current session', async () => {
    const { store, backend } = setup();
    await signIn(store, backend, 'token-a', { ...TEST_USER, is_email_verified: false });

    const reloaded = store.reloadProfile();
    backend.expectOne('/api/v1/auth/me/').flush(TEST_USER);

    await expect(reloaded).resolves.toEqual(TEST_USER);
    expect(store.isVerified()).toBe(true);
  });

  it('does nothing while signed out', async () => {
    const { store, backend } = setup();

    await expect(store.reloadProfile()).resolves.toBeNull();
    backend.expectNone('/api/v1/auth/me/');
  });
});
