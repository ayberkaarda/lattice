import { Component } from '@angular/core';
import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import {
  type ActivatedRouteSnapshot,
  type Route,
  Router,
  type RouterStateSnapshot,
  UrlSegment,
  UrlTree,
  provideRouter,
} from '@angular/router';

import { TEST_USER, signIn } from '../testing/auth-fixtures';
import { provideApiTesting, settle } from '../testing/http-testing';
import { AuthStore } from './auth.store';
import { authGuard, guarded, guestGuard, verifiedGuard } from './auth.guards';

@Component({ template: 'page' })
class PageComponent {}

const loadPage = () => Promise.resolve(PageComponent);

const routes = [
  ...guarded([{ path: 'login', loadComponent: loadPage }], guestGuard),
  ...guarded([{ path: 'verify-email', loadComponent: loadPage }], authGuard),
  ...guarded([{ path: 'workspaces', loadComponent: loadPage }], verifiedGuard),
  ...guarded([{ path: 'workspaces/:slug', loadComponent: loadPage }], verifiedGuard),
];

function setup() {
  TestBed.configureTestingModule({ providers: [...provideApiTesting(), provideRouter(routes)] });
  return {
    router: TestBed.inject(Router),
    store: TestBed.inject(AuthStore),
    backend: TestBed.inject(HttpTestingController),
  };
}

describe('session guards with the router', () => {
  it('sends a guest to the login page and keeps the attempted URL', async () => {
    const { router } = setup();

    await router.navigateByUrl('/workspaces/team?tab=members');

    expect(router.url).toBe('/login?returnUrl=%2Fworkspaces%2Fteam%3Ftab%3Dmembers');
  });

  it('waits for the session restore before deciding', async () => {
    const { router, store, backend } = setup();

    const restored = store.restoreSession();
    const navigation = router.navigateByUrl('/workspaces');
    await settle();
    backend.expectOne('/api/v1/auth/refresh/').flush({ access: 't', access_expires_at: 'later' });
    await settle();
    backend.expectOne('/api/v1/auth/me/').flush(TEST_USER);
    await restored;
    await navigation;

    expect(router.url).toBe('/workspaces');
  });

  it('sends a signed-in user away from guest pages', async () => {
    const { router, store, backend } = setup();
    await signIn(store, backend);

    await router.navigateByUrl('/login');

    expect(router.url).toBe('/workspaces');
  });

  it('sends an unverified user to the verification page', async () => {
    const { router, store, backend } = setup();
    const unverified = { ...TEST_USER, is_email_verified: false };
    await signIn(store, backend, 'token-1', unverified);
    const answerProfileReload = async () => {
      await settle(40);
      backend.expectOne('/api/v1/auth/me/').flush(unverified);
    };

    const first = router.navigateByUrl('/workspaces');
    await answerProfileReload();
    await first;
    expect(router.url).toBe('/verify-email');

    // The guest page sends them home, and home sends them on to the verification page.
    const second = router.navigateByUrl('/login');
    await answerProfileReload();
    await second;
    expect(router.url).toBe('/verify-email');
  });

  it('lets a guest open guest pages', async () => {
    const { router } = setup();

    await router.navigateByUrl('/login');

    expect(router.url).toBe('/login');
  });
});

describe('session guards called directly', () => {
  const state = (url: string) => ({ url }) as unknown as RouterStateSnapshot;
  const route = {} as unknown as ActivatedRouteSnapshot & Route;

  function run(
    guard: typeof authGuard,
    target: UrlSegment[] | RouterStateSnapshot,
  ): Promise<boolean | UrlTree> {
    return TestBed.runInInjectionContext(
      () =>
        guard(route, target as UrlSegment[] & RouterStateSnapshot) as Promise<boolean | UrlTree>,
    );
  }

  it('authGuard uses the router state URL as return URL', async () => {
    const { router } = setup();

    const result = await run(authGuard, state('/workspaces/team'));

    expect(result).toBeInstanceOf(UrlTree);
    expect(router.serializeUrl(result as UrlTree)).toBe('/login?returnUrl=%2Fworkspaces%2Fteam');
  });

  it('authGuard rebuilds the URL from segments outside a navigation', async () => {
    const { router } = setup();
    const segments = [new UrlSegment('workspaces', {}), new UrlSegment('team', {})];

    const result = await run(authGuard, segments);

    expect(router.serializeUrl(result as UrlTree)).toBe('/login?returnUrl=%2Fworkspaces%2Fteam');
  });

  it('verifiedGuard sends a guest to the login page', async () => {
    const { router } = setup();

    const result = await run(verifiedGuard, state('/workspaces'));

    expect(router.serializeUrl(result as UrlTree)).toBe('/login?returnUrl=%2Fworkspaces');
  });

  it('verifiedGuard and authGuard let a verified user through', async () => {
    const { store, backend } = setup();
    await signIn(store, backend);

    await expect(run(verifiedGuard, [])).resolves.toBe(true);
    await expect(run(authGuard, [])).resolves.toBe(true);
    await expect(run(guestGuard, [])).resolves.toBeInstanceOf(UrlTree);
  });
});

describe('guarded', () => {
  it('puts the guard before the route guards and keeps the rest of the route', () => {
    const own = () => true;
    const [route] = guarded([{ path: 'x', canMatch: [own], data: { a: 1 } }], authGuard);

    expect(route?.canMatch).toEqual([authGuard, own]);
    expect(route?.data).toEqual({ a: 1 });
    expect(guarded([{ path: 'y' }], guestGuard)[0]?.canMatch).toEqual([guestGuard]);
  });
});
