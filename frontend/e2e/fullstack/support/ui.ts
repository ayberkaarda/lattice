import { type Locator, type Page, expect } from '@playwright/test';

import { Mailbox } from './mail';

export interface Account {
  email: string;
  name: string;
  password: string;
}

export async function register(
  page: Page,
  account: Account,
  path = '/auth/register',
): Promise<void> {
  await page.goto(path);
  await submitRegistration(page, account);
}

export async function submitRegistration(page: Page, account: Account): Promise<void> {
  await page.getByLabel('Your name').fill(account.name);
  await page.getByLabel('Email address', { exact: true }).fill(account.email);
  await page.getByLabel('Password', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Check your inbox' })).toBeVisible();
}

/** Opens the verification link from the real email. */
export async function confirmEmail(page: Page, mailbox: Mailbox, account: Account): Promise<void> {
  const text = await mailbox.waitFor(account.email, 'Confirm your Lattice email address');
  await page.goto(Mailbox.link(text, '/auth/verify-email'));
  await expect(
    page.getByRole('heading', { level: 1, name: 'Email address confirmed' }),
  ).toBeVisible();
}

export async function submitSignIn(page: Page, account: Account): Promise<void> {
  await page.getByLabel('Email address', { exact: true }).fill(account.email);
  await page.getByLabel('Password', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

export async function signIn(page: Page, account: Account, path = '/auth/login'): Promise<void> {
  await page.goto(path);
  await submitSignIn(page, account);
}

export function accountMenu(page: Page, account: Account): Locator {
  return page.getByRole('button', { name: `Account menu for ${account.name}` });
}

export async function signOut(page: Page, account: Account): Promise<void> {
  await accountMenu(page, account).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
}

/** Registers, confirms the email and signs in; the page ends on the workspace list. */
export async function createVerifiedUser(
  page: Page,
  mailbox: Mailbox,
  account: Account,
): Promise<void> {
  await register(page, account);
  await confirmEmail(page, mailbox, account);
  await signIn(page, account);
  await expect(accountMenu(page, account)).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'Workspaces' })).toBeVisible();
}

export async function createWorkspace(page: Page, name: string): Promise<string> {
  await page.goto('/workspaces/new');
  await page.getByLabel('Name').fill(name);
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  const slug = /\/workspaces\/([^/?#]+)/u.exec(page.url())?.[1];
  if (!slug) {
    throw new Error(`No workspace slug in ${page.url()}`);
  }
  return slug;
}

export async function invite(
  page: Page,
  slug: string,
  email: string,
  role: 'Editor' | 'Viewer',
): Promise<void> {
  await page.goto(`/workspaces/${slug}/invitations`);
  await page.getByLabel('Email address', { exact: true }).fill(email);
  await page.getByLabel('Role').selectOption(role);
  await page.getByRole('button', { name: 'Send invitation' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: `Invitation sent to ${email}` }),
  ).toBeVisible();
}

/** Follows the emailed invitation link as a signed-in user and accepts it. */
export async function acceptInvitation(page: Page, link: string): Promise<void> {
  await page.goto(link);
  await page.getByRole('button', { name: 'Accept invitation' }).click();
  await expect(page.getByRole('heading', { level: 1, name: /^You joined / })).toBeVisible();
}
