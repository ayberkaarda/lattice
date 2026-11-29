import { type Page } from '@playwright/test';

import {
  createMap,
  createWorkspace,
  disposeAll,
  post,
  registerVerified,
  uuidv7,
} from './support/api';
import { SCHEMES, expectNoViolations } from './support/axe';
import { PASSWORD } from './support/env';
import { expect, test } from './support/fixtures';
import { Mailbox } from './support/mail';
import { accountMenu, signIn } from './support/ui';

/**
 * axe on every routed page that accessibility.spec.ts and editor-a11y.spec.ts do not already
 * cover: the signed-out auth pages (also with form errors), the not-found page, the map list,
 * the editor's error state and the invitation page. Every finding fails, in light and dark.
 */

interface Screen {
  label: string;
  path: string;
  ready: (page: Page) => Promise<void>;
}

const h1 = (name: string | RegExp) => async (page: Page) => {
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
};

async function scan(page: Page, screens: readonly Screen[]): Promise<void> {
  for (const scheme of SCHEMES) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const screen of screens) {
      await page.goto(screen.path);
      await screen.ready(page);
      await expectNoViolations(page, `${screen.label} (${scheme})`);
    }
  }
}

test('the signed-out pages have no accessibility violations', async ({ page }) => {
  await scan(page, [
    { label: 'sign in', path: '/auth/login', ready: h1('Sign in to Lattice') },
    { label: 'register', path: '/auth/register', ready: h1('Create your account') },
    { label: 'forgot password', path: '/auth/forgot-password', ready: h1('Reset your password') },
    { label: 'check email', path: '/auth/check-email', ready: h1('Check your inbox') },
    { label: 'verify email without a token', path: '/auth/verify-email', ready: h1(/.+/u) },
    {
      label: 'reset password without a token',
      path: '/auth/reset-password',
      ready: h1('This link is incomplete'),
    },
    { label: 'not found', path: '/no-such-page', ready: h1('Page not found') },
  ]);

  // Forms showing their validation errors.
  for (const scheme of SCHEMES) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto('/auth/login');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByLabel('Email address', { exact: true })).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    await expectNoViolations(page, `sign in with errors (${scheme})`);
    await page.goto('/auth/register');
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByLabel('Your name')).toHaveAttribute('aria-invalid', 'true');
    await expectNoViolations(page, `register with errors (${scheme})`);
  }
});

test('the map list, the editor error state, the invitation page and not-found have no accessibility violations', async ({
  page,
  openContext,
  mailbox,
  address,
}) => {
  const owner = await registerVerified(mailbox, {
    email: address('maple'),
    name: 'Maple Owner',
    password: PASSWORD,
  });
  const slug = await createWorkspace(owner, `Maps ${Date.now().toString(36)}`);
  await createMap(owner, slug, 'Quarterly plan');
  const archived = await createMap(owner, slug, 'Old plan');
  await post(owner, `/api/v1/maps/${archived.id}/archive/`, {});
  await createMap(owner, slug, 'Hiring');

  await signIn(page, owner.account);
  await expect(accountMenu(page, owner.account)).toBeVisible();
  await scan(page, [
    {
      label: 'map list',
      path: `/workspaces/${slug}`,
      ready: async (current) => {
        await expect(current.getByRole('link', { name: /Quarterly plan/u })).toBeVisible();
        await expect(current.getByRole('link', { name: /Hiring/u })).toBeVisible();
      },
    },
    {
      label: 'editor, map not found',
      path: `/workspaces/${slug}/maps/${uuidv7()}`,
      ready: async (current) => {
        await expect(current.getByRole('heading', { name: 'Map not found' })).toBeVisible();
      },
    },
    {
      label: 'editor, archived map',
      path: `/workspaces/${slug}/maps/${archived.id}`,
      ready: async (current) => {
        await expect(current.getByRole('heading', { name: 'This map is archived' })).toBeVisible();
      },
    },
    { label: 'not found (signed in)', path: '/workspaces-nope/x', ready: h1('Page not found') },
  ]);

  // An invitee opens the emailed link while signed in: the accept page.
  const invitee = await registerVerified(mailbox, {
    email: address('ivy'),
    name: 'Ivy Invitee',
    password: PASSWORD,
  });
  await post(owner, `/api/v1/workspaces/${slug}/invitations/`, {
    email: invitee.account.email,
    role: 'viewer',
  });
  const link = Mailbox.link(
    await mailbox.waitFor(invitee.account.email, 'invited'),
    '/invitations/accept',
  );
  const second = await (await openContext()).newPage();
  await signIn(second, invitee.account);
  await expect(accountMenu(second, invitee.account)).toBeVisible();
  for (const scheme of SCHEMES) {
    await second.emulateMedia({ colorScheme: scheme });
    await second.goto(link);
    await expect(second.getByRole('button', { name: 'Accept invitation' })).toBeVisible();
    await expectNoViolations(second, `invitation accept (${scheme})`);
  }
  await second.getByRole('button', { name: 'Accept invitation' }).click();
  await expect(second.getByRole('heading', { level: 1, name: /^You joined / })).toBeVisible();
  await expectNoViolations(second, 'invitation accepted (dark)');
  await disposeAll(owner, invitee);
});

test('the password reset form from a real emailed link has no accessibility violations', async ({
  page,
  mailbox,
  address,
}) => {
  const account = { email: address('rena'), name: 'Rena Reset', password: PASSWORD };
  const session = await registerVerified(mailbox, account);
  await post(session, '/api/v1/auth/password-reset/request/', { email: account.email });
  const link = Mailbox.link(await mailbox.waitFor(account.email, 'reset'), '/auth/reset-password');

  const password = page.getByLabel('New password', { exact: true });
  for (const scheme of SCHEMES) {
    await page.emulateMedia({ colorScheme: scheme });
    // A fresh load each time: the page reads the token from the fragment on start.
    await page.goto('/auth/login');
    await page.goto(link);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Choose a new password' }),
    ).toBeVisible();
    await expect(password).toBeVisible();
    await expectNoViolations(page, `reset password form (${scheme})`);

    // Validation errors: empty, then too short.
    await page.getByRole('button', { name: 'Set new password' }).click();
    await expect(password).toHaveAttribute('aria-invalid', 'true');
    await expectNoViolations(page, `reset password, empty (${scheme})`);
    await password.fill('short');
    await page.getByRole('button', { name: 'Set new password' }).click();
    await expect(password).toHaveAttribute('aria-invalid', 'true');
    await expectNoViolations(page, `reset password, too short (${scheme})`);
  }
  // The token was never used: nothing was changed.
  await disposeAll(session);
});
