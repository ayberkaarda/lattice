import { Component } from '@angular/core';
import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';

import { TEST_USER, problemBody, signIn } from '../testing/auth-fixtures';
import { provideApiTesting, settle } from '../testing/http-testing';
import { FakeChannelHub } from '../testing/session-fakes';
import { AuthStore } from './auth.store';
import { provideAuth } from './provide-auth';

@Component({ template: 'page' })
class PageComponent {}

function setup(hub = new FakeChannelHub()) {
  TestBed.configureTestingModule({
    providers: [
      ...provideApiTesting({ hub }),
      provideRouter([
        { path: 'login', component: PageComponent },
        { path: 'workspaces/:slug', component: PageComponent },
      ]),
      provideAuth(),
    ],
  });
  return {
    store: TestBed.inject(AuthStore),
    router: TestBed.inject(Router),
    backend: TestBed.inject(HttpTestingController),
  };
}

/** Answers the silent restore that `provideAuth` starts with "no session". */
async function declineRestore(backend: HttpTestingController): Promise<void> {
  await settle();
  backend
    .expectOne('/api/v1/auth/refresh/')
    .flush(problemBody('AUTHENTICATION_FAILED', 401), { status: 401, statusText: 'Unauthorized' });
  await settle();
}

describe('provideAuth', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('starts the silent session restore on start-up', async () => {
    const { store, backend } = setup();

    expect(store.status()).toBe('restoring');
    await settle();
    backend.expectOne('/api/v1/auth/refresh/').flush({ access: 't', access_expires_at: 'later' });
    await settle();
    backend.expectOne('/api/v1/auth/me/').flush(TEST_USER);
    await store.whenRestored();

    expect(store.status()).toBe('authenticated');
  });

  it('goes to the login page with a return URL when another tab signs out', async () => {
    const hub = new FakeChannelHub();
    const { store, router, backend } = setup(hub);
    await declineRestore(backend);
    await signIn(store, backend);
    await router.navigateByUrl('/workspaces/team');

    hub.inject({ kind: 'signed-out' });
    await settle(30);

    expect(router.url).toBe('/login?returnUrl=%2Fworkspaces%2Fteam');
  });

  it('goes to the login page without a return URL after a logout', async () => {
    const { store, router, backend } = setup();
    await declineRestore(backend);
    await signIn(store, backend);
    await router.navigateByUrl('/workspaces/team');

    const done = store.logout();
    backend
      .expectOne('/api/v1/auth/logout/')
      .flush(null, { status: 204, statusText: 'No Content' });
    await done;
    await settle(30);

    expect(router.url).toBe('/login');
  });
});
