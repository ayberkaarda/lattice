import { type Page, type Response } from '@playwright/test';

import { NEW_PASSWORD, PASSWORD } from './support/env';
import { expect, test } from './support/fixtures';
import { Mailbox } from './support/mail';
import {
  type Account,
  accountMenu,
  confirmEmail,
  createVerifiedUser,
  register,
  signIn,
  signOut,
  submitSignIn,
} from './support/ui';

const REFRESH_COOKIE = '__Host-lattice_rt';

test('register, confirm in a second tab, and the first tab proceeds without a reload', async ({
  page,
  context,
  mailbox,
  address,
}) => {
  const account: Account = { email: address('ada'), name: 'Ada Verify', password: PASSWORD };

  await register(page, account);
  await expect(page.getByText(account.email)).toBeVisible();

  // Before the link is opened the account cannot use verified pages.
  await signIn(page, account);
  await expect(accountMenu(page, account)).toBeVisible();
  await page.goto('/workspaces');
  await expect(
    page.getByRole('heading', { level: 1, name: 'Confirm your email address' }),
  ).toBeVisible();

  // The emailed link is opened in another tab, like a link from a mail client.
  const second = await context.newPage();
  await confirmEmail(second, mailbox, account);
  expect(second.url()).not.toContain('token');

  // The first tab learns about it without a reload.
  await page.getByRole('link', { name: 'Continue to your workspaces' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Workspaces' })).toBeVisible();
  await expect(page).toHaveURL(/\/workspaces$/u);
});

test('a session survives a reload through the refresh cookie and logout clears it', async ({
  page,
  context,
  mailbox,
  address,
}) => {
  const account: Account = { email: address('lin'), name: 'Lin Session', password: PASSWORD };
  await createVerifiedUser(page, mailbox, account);

  const cookies = await context.cookies();
  const refresh = cookies.find((cookie) => cookie.name === REFRESH_COOKIE);
  expect(refresh).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Strict', path: '/' });
  // Nothing sensitive is stored where scripts can read it.
  const storage = await page.evaluate(() => [
    JSON.stringify(Object.entries(localStorage)),
    JSON.stringify(Object.entries(sessionStorage)),
    document.cookie,
  ]);
  expect(storage.join('')).not.toMatch(/eyJ|lattice_rt/u);

  const refreshed = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/v1/auth/refresh/',
  );
  await page.reload();
  expect((await refreshed).status()).toBe(200);
  await expect(accountMenu(page, account)).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'Workspaces' })).toBeVisible();

  await signOut(page, account);
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Lattice' })).toBeVisible();
  expect((await context.cookies()).some((cookie) => cookie.name === REFRESH_COOKIE)).toBe(false);

  await page.goto('/workspaces');
  await expect(page).toHaveURL(/\/auth\/login/u);
});

test('resetting the password through the emailed link ends the other sessions', async ({
  page,
  openContext,
  mailbox,
  address,
}) => {
  const account: Account = { email: address('rae'), name: 'Rae Reset', password: PASSWORD };
  await createVerifiedUser(page, mailbox, account);

  const other = await (await openContext()).newPage();
  await other.goto('/auth/forgot-password');
  await other.getByLabel('Email address', { exact: true }).fill(account.email);
  await other.getByRole('button', { name: /reset|send/i }).click();
  const text = await mailbox.waitFor(account.email, 'reset');
  await other.goto(Mailbox.link(text, '/auth/reset-password'));
  await other.getByRole('textbox', { name: 'New password' }).fill(NEW_PASSWORD);
  await other.getByRole('button', { name: /reset|save|change|set/i }).click();
  await expect(other.getByRole('heading', { level: 1 })).toContainText(/password/i);

  // The first browser's session is over: the refresh cookie no longer works.
  await page.reload();
  await expect(page).toHaveURL(/\/auth\/login/u);

  // The old password is rejected, the new one works.
  const renewed = { ...account, password: NEW_PASSWORD };
  await submitSignIn(page, account);
  await expect(page.getByRole('alert')).toBeVisible();
  await page.reload();
  await signIn(page, renewed);
  await expect(accountMenu(page, renewed)).toBeVisible();
});

test('two tabs share one refresh rotation and stay signed in', async ({
  page,
  context,
  mailbox,
  address,
}) => {
  const account: Account = { email: address('tab'), name: 'Tab Pair', password: PASSWORD };
  await createVerifiedUser(page, mailbox, account);

  const second = await context.newPage();
  await second.goto('/account');
  await page.goto('/account');
  await expect(accountMenu(second, account)).toBeVisible();
  await expect(accountMenu(page, account)).toBeVisible();

  // Simulate an expired access token: each tab's first workspace-list request answers 401.
  const rejected = new Map<Page, string>();
  await context.route(/\/api\/v1\/workspaces\/(\?.*)?$/u, async (route) => {
    const owner = route.request().frame().page();
    if (rejected.has(owner)) {
      await route.continue();
      return;
    }
    rejected.set(owner, (await route.request().allHeaders())['authorization'] ?? '');
    await route.fulfill({
      status: 401,
      contentType: 'application/problem+json',
      body: JSON.stringify({
        type: 'urn:lattice:problem:authentication-failed',
        title: 'Unauthorized',
        status: 401,
        detail: 'The access token has expired.',
        reason: 'AUTHENTICATION_FAILED',
      }),
    });
  });
  const rotations: { method: string; status: number }[] = [];
  context.on('response', (response) => {
    if (new URL(response.url()).pathname === '/api/v1/auth/refresh/') {
      rotations.push({ method: response.request().method(), status: response.status() });
    }
  });
  const isList = (response: Response): boolean =>
    /\/api\/v1\/workspaces\/(\?.*)?$/u.test(response.url()) && response.status() === 200;
  const listed = [page, second].map((tab) => tab.waitForResponse(isList));

  await Promise.all([
    page.getByRole('link', { name: 'Workspaces' }).click(),
    second.getByRole('link', { name: 'Workspaces' }).click(),
  ]);
  // Wait for the retried list requests, which only happen after the refresh finished.
  const retried = await Promise.all(listed);
  for (const tab of [page, second]) {
    await expect(tab.getByRole('heading', { level: 1, name: 'Workspaces' })).toBeVisible();
    await expect(accountMenu(tab, account)).toBeVisible();
  }
  expect(rejected.size).toBe(2);
  // Exactly one rotation served both tabs, and the retries used the new access token.
  expect(rotations).toEqual([{ method: 'POST', status: 200 }]);
  for (const [index, response] of retried.entries()) {
    const tab = [page, second][index];
    const before = tab ? rejected.get(tab) : undefined;
    const after = (await response.request().allHeaders())['authorization'];
    expect(after).toMatch(/^Bearer \S+/u);
    expect(after).not.toBe(before);
  }
  await expect(page).not.toHaveURL(/\/auth\/login/u);
  await expect(second).not.toHaveURL(/\/auth\/login/u);
});

test('rate limits stay active: repeated failed sign-ins are throttled', async ({
  page,
  address,
}) => {
  const account: Account = {
    email: address('lim'),
    name: 'Lim Throttle',
    password: 'wrong-password-123',
  };
  await page.goto('/auth/login');
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await submitSignIn(page, account);
    await expect(page.getByRole('alert')).toBeVisible();
  }
  await expect(page.getByRole('alert')).toContainText('Too many attempts');
});
