import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';

/**
 * Auth screens against a mocked API: every `/api/v1/` call is answered here, so these checks
 * run without a backend. Keyboard use, focus handling, token hygiene and accessibility are
 * checked in a real browser.
 */

const USER = {
  id: '018f2f4e-0000-7000-8000-000000000001',
  email: 'ada@example.com',
  display_name: 'Ada Lovelace',
  is_email_verified: true,
  created_at: '2026-11-01T10:00:00Z',
  avatar_url: null,
  preferences: {},
};
const TOKEN = { access: 'token-1', access_expires_at: '2099-01-01T00:00:00Z' };

interface Reply {
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

type Handlers = Record<string, Reply | ((route: Route) => Reply)>;

function problem(reason: string, status: number): Reply {
  return { status, body: { type: 'about:blank', title: reason, status, detail: reason, reason } };
}

async function mockApi(page: Page, handlers: Handlers): Promise<string[]> {
  const calls: string[] = [];
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url());
    const key = `${route.request().method()} ${url.pathname.replace('/api/v1', '')}`;
    calls.push(key);
    const handler = handlers[key];
    const reply =
      typeof handler === 'function' ? handler(route) : (handler ?? problem('NOT_FOUND', 404));
    const status = reply.status ?? 200;
    await route.fulfill({
      status,
      contentType: status >= 400 ? 'application/problem+json' : 'application/json',
      headers: reply.headers ?? {},
      body: reply.body === undefined ? '' : JSON.stringify(reply.body),
    });
  });
  return calls;
}

const signedOut: Handlers = { 'POST /auth/refresh/': problem('AUTHENTICATION_FAILED', 401) };

async function expectNoAxeViolations(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.map((violation) => violation.id)).toEqual([]);
}

test('signs in with the keyboard alone and returns to the requested page', async ({ page }) => {
  await mockApi(page, {
    ...signedOut,
    'POST /auth/login/': { body: { ...TOKEN, user: USER } },
    'GET /auth/me/': { body: USER },
  });

  await page.goto('/account');
  await expect(page).toHaveURL(/\/auth\/login\?returnUrl=%2Faccount$/u);
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Lattice' })).toBeVisible();

  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to main content' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('main')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Email address')).toBeFocused();
  await page.keyboard.type('ada@example.com');
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Password', { exact: true })).toBeFocused();
  await page.keyboard.type('correct horse battery');
  await page.keyboard.press('Enter');

  await expect(page).toHaveURL(/\/account$/u);
  const heading = page.getByRole('heading', { level: 1, name: 'Account settings' });
  await expect(heading).toBeFocused();
  await expect(page.getByRole('button', { name: 'Account menu for Ada Lovelace' })).toBeVisible();
});

test('announces a throttled sign-in with a retry hint', async ({ page }) => {
  await mockApi(page, {
    ...signedOut,
    'POST /auth/login/': { ...problem('RATE_LIMITED', 429), headers: { 'Retry-After': '120' } },
  });

  await page.goto('/auth/login');
  await page.getByLabel('Email address').fill('ada@example.com');
  await page.getByLabel('Password', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: 'Sign in' }).click();

  await expect(page.getByRole('alert')).toHaveText('Too many attempts. Try again in 2 minutes.');
});

const INVITE_SECRET = 'invite-secret-7Qx2';
const WORKSPACE = {
  id: '018f2f4e-0000-7000-8000-0000000000aa',
  slug: 'research-lab',
  name: 'Research lab',
  role: 'editor',
  plan: 'free',
  created_at: '2026-11-01T10:00:00Z',
  created_by: '018f2f4e-0000-7000-8000-000000000009',
};

interface Trail {
  /** Every top-level URL the tab showed after the first navigation, incl. history API changes. */
  readonly urls: string[];
  /** Every document request (full URL with query) the browser sent. */
  readonly documents: string[];
  /** Bodies of the invitation-accept requests. */
  readonly accepts: unknown[];
}

/** Records the tab's URL trail and the document requests from the next navigation on. */
function recordTrail(page: Page): Trail {
  const trail: Trail = { urls: [], documents: [], accepts: [] };
  let first = true;
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) {
      return;
    }
    if (first) {
      first = false;
      return;
    }
    trail.urls.push(frame.url());
  });
  page.on('request', (request) => {
    if (request.resourceType() === 'document') {
      trail.documents.push(request.url());
    }
    if (
      request.method() === 'POST' &&
      new URL(request.url()).pathname.endsWith('/invitations/accept/')
    ) {
      trail.accepts.push(request.postDataJSON());
    }
  });
  return trail;
}

function expectNoSecret(trail: Trail, page: Page): void {
  const leaks = [...trail.urls, ...trail.documents, page.url()].filter((url) =>
    url.includes(INVITE_SECRET),
  );
  expect(leaks).toEqual([]);
}

const inviteHandlers: Handlers = {
  ...signedOut,
  'POST /auth/login/': { body: { ...TOKEN, user: USER } },
  'POST /auth/register/': { status: 202, body: { detail: 'ok' } },
  'GET /auth/me/': { body: USER },
  'POST /invitations/accept/': { body: WORKSPACE },
};

async function signIn(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Lattice' })).toBeVisible();
  await page.getByLabel('Email address').fill('ada@example.com');
  await page.getByLabel('Password', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: 'Sign in' }).click();
}

async function acceptInvitation(page: Page, trail: Trail): Promise<void> {
  await expect(page).toHaveURL(/\/invitations\/accept$/u);
  await page.getByRole('button', { name: 'Accept invitation' }).click();
  await expect.poll(() => trail.accepts).toEqual([{ token: INVITE_SECRET }]);
}

test('carries an invitation through sign-in without the token in any URL', async ({ page }) => {
  await mockApi(page, inviteHandlers);
  const trail = recordTrail(page);

  await page.goto(`/invitations/accept#token=${INVITE_SECRET}`);
  await expect(page).toHaveURL(/\/auth\/login\?returnUrl=%2Finvitations%2Faccept$/u);
  await signIn(page);
  await acceptInvitation(page, trail);

  expectNoSecret(trail, page);
});

test('carries an invitation through registration and the inbox page', async ({ page }) => {
  await mockApi(page, inviteHandlers);
  const trail = recordTrail(page);

  await page.goto(`/invitations/accept#token=${INVITE_SECRET}`);
  await page.getByRole('link', { name: 'Create an account' }).click();
  await expect(page).toHaveURL(/\/auth\/register\?returnUrl=%2Finvitations%2Faccept$/u);
  await page.getByLabel('Your name').fill('Ada Lovelace');
  await page.getByLabel('Email address').fill('ada@example.com');
  await page.getByLabel('Password', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText(/Keep this tab open/u)).toBeVisible();
  await page.getByRole('link', { name: 'Go to sign in' }).click();
  await signIn(page);
  await acceptInvitation(page, trail);

  expectNoSecret(trail, page);
});

test('drops the invitation token on reload instead of exposing it', async ({ page }) => {
  await mockApi(page, inviteHandlers);
  const trail = recordTrail(page);

  await page.goto(`/invitations/accept#token=${INVITE_SECRET}`);
  await expect(page).toHaveURL(/\/auth\/login\?returnUrl=%2Finvitations%2Faccept$/u);
  await page.reload();
  await signIn(page);

  await expect(page).toHaveURL(/\/invitations\/accept$/u);
  await expect(page.getByRole('button', { name: 'Accept invitation' })).toHaveCount(0);
  expect(trail.accepts).toEqual([]);
  expect(trail.documents.length).toBeGreaterThanOrEqual(2);
  expectNoSecret(trail, page);
});

test('confirms an email address and removes the token from the address bar', async ({ page }) => {
  const calls = await mockApi(page, {
    ...signedOut,
    'POST /auth/verify-email/': { body: USER },
  });

  await page.goto('/auth/verify-email#token=abc123');

  await expect(
    page.getByRole('heading', { level: 1, name: 'Email address confirmed' }),
  ).toBeVisible();
  expect(new URL(page.url()).hash).toBe('');
  expect(calls).toContain('POST /auth/verify-email/');
});

test('registers and continues to the inbox page', async ({ page }) => {
  await mockApi(page, {
    ...signedOut,
    'POST /auth/register/': { status: 202, body: { detail: 'ok' } },
  });

  await page.goto('/auth/register');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByLabel('Your name')).toBeFocused();
  await expect(page.getByText('Enter the name others will see.')).toBeVisible();

  await page.getByLabel('Your name').fill('Ada Lovelace');
  await page.getByLabel('Email address').fill('ada@example.com');
  await page.getByLabel('Password', { exact: true }).fill('correct horse battery');
  await page.getByRole('button', { name: 'Create account' }).click();

  const heading = page.getByRole('heading', { level: 1, name: 'Check your inbox' });
  await expect(heading).toBeFocused();
  await expect(page.getByText('ada@example.com')).toBeVisible();
});

for (const path of ['/auth/login', '/auth/register', '/auth/forgot-password', '/no/such/page']) {
  test(`has no detectable accessibility violations on ${path}`, async ({ page }) => {
    await mockApi(page, signedOut);
    await page.goto(path);
    await expect(page.locator('main h1')).toBeVisible();

    await expectNoAxeViolations(page);
  });
}

for (const scheme of ['light', 'dark'] as const) {
  test(`has no accessibility violations on the account page in ${scheme} mode`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await mockApi(page, {
      'POST /auth/refresh/': { body: TOKEN },
      'GET /auth/me/': { body: USER },
    });
    await page.goto('/account');
    await expect(page.getByRole('heading', { level: 1, name: 'Account settings' })).toBeVisible();

    await expectNoAxeViolations(page);
  });
}

test('switches the theme from the header and keeps the choice', async ({ page }) => {
  await mockApi(page, signedOut);
  await page.goto('/auth/login');

  await page.getByRole('button', { name: /^Theme:/u }).click();
  await page.getByRole('menuitemradio', { name: 'Dark' }).click();

  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByRole('button', { name: 'Theme: Dark' })).toBeVisible();
});
