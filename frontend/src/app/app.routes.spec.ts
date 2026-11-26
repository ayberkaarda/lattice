import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Title } from '@angular/platform-browser';
import {
  NavigationEnd,
  NavigationStart,
  provideRouter,
  Router,
  withComponentInputBinding,
} from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { screen } from '@testing-library/angular';

import { guestPages, publicPages, routes, sessionPages, verifiedPages } from './app.routes';
import { AuthStore } from './core/auth/auth.store';
import { PendingFragment } from './core/auth/pending-fragment';
import { loginResponse, signIn, TEST_USER } from './core/testing/auth-fixtures';
import { provideApiTesting, settle } from './core/testing/http-testing';
import { readFragmentToken } from './features/auth/fragment-token';
import { typeInto } from './features/auth/testing/auth-testing';
import { InvitationToken } from './features/workspaces/data/invitation-token';

const UNVERIFIED = { ...TEST_USER, is_email_verified: false };

/** Every URL the router navigates to from now on, as requested and after redirects. */
function recordUrls(router: Router): string[] {
  const urls: string[] = [];
  router.events.subscribe((event) => {
    if (event instanceof NavigationStart) {
      urls.push(event.url);
    } else if (event instanceof NavigationEnd) {
      urls.push(event.urlAfterRedirects);
    }
  });
  return urls;
}

/**
 * The invitation token as the invitation page sees it: taken into its own memory, or still
 * waiting in `PendingFragment` for the page to claim it.
 */
function tokenForInvitationPage(): string | null {
  const claimed = TestBed.inject(InvitationToken).token();
  if (claimed !== null) {
    return claimed;
  }
  return readFragmentToken(TestBed.inject(PendingFragment).claim('/invitations/accept'));
}

async function setup(user?: typeof TEST_USER) {
  TestBed.configureTestingModule({
    providers: [...provideApiTesting(), provideRouter(routes, withComponentInputBinding())],
  });
  const store = TestBed.inject(AuthStore);
  const backend = TestBed.inject(HttpTestingController);
  if (user !== undefined) {
    await signIn(store, backend, 'token-1', user);
  }
  const harness = await RouterTestingHarness.create();
  const router = TestBed.inject(Router);
  return {
    harness,
    router,
    store,
    backend,
    async go(url: string): Promise<string> {
      await harness.navigateByUrl(url);
      await settle();
      return router.url;
    },
  };
}

describe('routes', () => {
  it('contains every page group, each behind its guard', () => {
    const groups = [guestPages, sessionPages, verifiedPages, publicPages];

    expect(routes).toHaveLength(groups.reduce((count, group) => count + group.length, 0));
    expect(routes.at(-1)?.path).toBe('**');
  });

  it('lands a signed-out visitor on the sign-in page', async () => {
    const { go } = await setup();

    expect(await go('/')).toBe('/auth/login');
    expect(TestBed.inject(Title).getTitle()).toBe('Sign in – Lattice');
  });

  it('lands a signed-in user on the workspace list', async () => {
    const { go } = await setup(TEST_USER);

    expect(await go('/')).toBe('/workspaces');
  });

  it('sends the guards’ short paths to their screens with query and fragment', async () => {
    const { go } = await setup();

    expect(await go('/login?returnUrl=%2Fworkspaces')).toBe('/auth/login?returnUrl=%2Fworkspaces');
    expect(await go('/verify-email#token=abc')).toBe('/auth/verify-email#token=abc');
  });

  it.each([
    ['/account', '/auth/login?returnUrl=%2Faccount'],
    ['/workspaces/team/members', '/auth/login?returnUrl=%2Fworkspaces%2Fteam%2Fmembers'],
    ['/invitations/accept#token=abc', '/auth/login?returnUrl=%2Finvitations%2Faccept'],
  ])('sends a signed-out visitor from %s to sign in and back', async (url, target) => {
    const { go } = await setup();

    expect(await go(url)).toBe(target);
  });

  it('keeps a signed-out visitor’s invitation token in memory, out of the return URL', async () => {
    const { go } = await setup();

    expect(await go('/invitations/accept#token=abc')).toBe(
      '/auth/login?returnUrl=%2Finvitations%2Faccept',
    );
    expect(TestBed.inject(PendingFragment).claim('/invitations/accept')).toBe('token=abc');
  });

  it('brings a visitor back to the invitation with its token after signing in', async () => {
    const { go, backend, router, harness } = await setup();
    await go('/invitations/accept#token=invite-token');
    const visited = recordUrls(router);

    typeInto(screen.getByLabelText('Email address'), 'ada@example.com');
    typeInto(screen.getByLabelText('Password'), 'correct horse battery');
    screen.getByRole('button', { name: 'Sign in' }).click();
    await settle();
    backend.expectOne('/api/v1/auth/login/').flush(loginResponse('token-1'));
    for (let round = 0; round < 5; round += 1) {
      await settle();
      await harness.fixture.whenStable();
    }

    expect(router.url).toBe('/invitations/accept');
    expect(tokenForInvitationPage()).toBe('invite-token');
    expect(visited.filter((url) => url.includes('invite-token'))).toEqual([]);
  });

  it('keeps the invitation token through registration and the inbox page in the same tab', async () => {
    const { go, backend, router, harness } = await setup();
    const settleAll = async (): Promise<void> => {
      for (let round = 0; round < 5; round += 1) {
        await settle();
        await harness.fixture.whenStable();
      }
    };
    const back = '?returnUrl=%2Finvitations%2Faccept';
    await go('/invitations/accept#token=invite-token');
    const visited = recordUrls(router);

    screen.getByRole('link', { name: 'Create an account' }).click();
    await settleAll();
    expect(router.url).toBe(`/auth/register${back}`);

    typeInto(screen.getByLabelText('Your name'), 'Grace');
    typeInto(screen.getByLabelText('Email address'), 'grace@example.com');
    typeInto(screen.getByLabelText('Password'), 'correct horse battery');
    screen.getByRole('button', { name: 'Create account' }).click();
    await settleAll();
    backend.expectOne('/api/v1/auth/register/').flush({ detail: 'ok' });
    await settleAll();
    expect(router.url).toBe(`/auth/check-email${back}`);
    expect(screen.getByText(/Keep this tab open/u)).toBeTruthy();

    screen.getByRole('link', { name: 'Go to sign in' }).click();
    await settleAll();
    expect(router.url).toBe(`/auth/login${back}`);
    typeInto(screen.getByLabelText('Email address'), 'grace@example.com');
    typeInto(screen.getByLabelText('Password'), 'correct horse battery');
    screen.getByRole('button', { name: 'Sign in' }).click();
    await settleAll();
    backend.expectOne('/api/v1/auth/login/').flush(loginResponse('token-1'));
    await settleAll();

    expect(router.url).toBe('/invitations/accept');
    expect(tokenForInvitationPage()).toBe('invite-token');
    expect(visited.filter((url) => url.includes('invite-token'))).toEqual([]);
  });

  it('lets an unverified user open the invitation page but not the workspaces', async () => {
    const { go, backend, router } = await setup(UNVERIFIED);

    await go('/invitations/accept#token=abc');
    expect(router.url.startsWith('/invitations/accept')).toBe(true);

    // The verified-user guard looks at a fresh profile once before sending them away.
    const opening = go('/workspaces');
    await vi.waitFor(() => {
      const [profile] = backend.match('/api/v1/auth/me/');
      expect(profile).toBeDefined();
      profile?.flush(UNVERIFIED);
    });
    expect(await opening).toBe('/auth/verify-email');
    expect(await go('/account')).toBe('/account');
  });

  it.each(['/auth/login', '/auth/register', '/auth/forgot-password', '/auth/check-email'])(
    'keeps a signed-in user away from %s',
    async (url) => {
      const { go } = await setup(TEST_USER);

      expect(await go(url)).toBe('/workspaces');
    },
  );

  it.each(['/auth/verify-email#token=abc', '/auth/reset-password#token=abc'])(
    'opens the email link %s whether or not someone is signed in',
    async (url) => {
      const { go } = await setup(TEST_USER);

      expect(await go(url)).toBe(url);
    },
  );

  it.each([
    ['/auth/login', 'Sign in to Lattice'],
    ['/auth/register', 'Create your account'],
    ['/auth/check-email', 'Check your inbox'],
    ['/auth/forgot-password', 'Reset your password'],
    ['/auth/verify-email', 'Confirm your email address'],
    ['/auth/reset-password', 'This link is incomplete'],
  ])('loads %s for a signed-out visitor', async (url, heading) => {
    const { go } = await setup();

    expect(await go(url)).toBe(url);
    expect(screen.getByRole('heading', { level: 1, name: heading })).toBeTruthy();
  });

  it('shows the not-found page for unknown paths', async () => {
    const { go } = await setup();

    expect(await go('/no/such/page')).toBe('/no/such/page');
    expect(TestBed.inject(Title).getTitle()).toBe('Page not found – Lattice');
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeTruthy();
  });
});
