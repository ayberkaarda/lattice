import { type BrowserContext, type Page } from '@playwright/test';

import { PASSWORD } from './support/env';
import { expect, test } from './support/fixtures';
import { Mailbox } from './support/mail';
import {
  type Account,
  acceptInvitation,
  confirmEmail,
  createVerifiedUser,
  createWorkspace,
  invite,
  register,
  signIn,
  submitRegistration,
  submitSignIn,
} from './support/ui';

function person(email: string, name: string): Account {
  return { email, name, password: PASSWORD };
}

/** Invites `member` to the workspace and lets them accept in their own browser context. */
async function addMember(options: {
  ownerPage: Page;
  slug: string;
  member: Account;
  role: 'Editor' | 'Viewer';
  mailbox: Mailbox;
  openContext: () => Promise<BrowserContext>;
}): Promise<Page> {
  const { ownerPage, slug, member, role, mailbox, openContext } = options;
  await invite(ownerPage, slug, member.email, role);
  const page = await (await openContext()).newPage();
  await createVerifiedUser(page, mailbox, member);
  const text = await mailbox.waitFor(member.email, 'invited');
  await acceptInvitation(page, Mailbox.link(text, '/invitations/accept'));
  await page.getByRole('link', { name: 'Open workspace' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  return page;
}

function tab(page: Page, name: string): ReturnType<Page['getByRole']> {
  return page.getByRole('link', { name, exact: true });
}

async function openMembers(page: Page, slug: string): Promise<void> {
  await page.goto(`/workspaces/${slug}/members`);
  await expect(page.getByRole('heading', { level: 2, name: 'Members' })).toBeVisible();
}

test('create a workspace and rename it', async ({ page, mailbox, address }) => {
  const owner = person(address('olga'), 'Olga Owner');
  await createVerifiedUser(page, mailbox, owner);

  const name = `Atlas ${Date.now().toString(36)}`;
  const slug = await createWorkspace(page, name);
  await expect(tab(page, 'Settings')).toBeVisible();

  await tab(page, 'Settings').click();
  const renamed = `${name} renamed`;
  await page.getByLabel('Workspace name').fill(renamed);
  await page.getByRole('button', { name: 'Save name' }).click();
  await expect(page.getByRole('heading', { level: 1, name: renamed })).toBeVisible();

  // The address (slug) is immutable; the list shows the new name.
  expect(page.url()).toContain(slug);
  await page.goto('/workspaces');
  await expect(page.getByText(renamed)).toBeVisible();
});

test('invite an editor who registers, verifies in a second tab and accepts', async ({
  page,
  openContext,
  mailbox,
  address,
}) => {
  const owner = person(address('olga'), 'Olga Owner');
  const editor = person(address('eddie'), 'Eddie Editor');
  await createVerifiedUser(page, mailbox, owner);
  const slug = await createWorkspace(page, `Guild ${Date.now().toString(36)}`);
  await invite(page, slug, editor.email, 'Editor');

  // The invitee follows the emailed link before having an account.
  const invitee = await openContext();
  const first = await invitee.newPage();
  const visited: string[] = [];
  first.on('framenavigated', (frame) => {
    if (frame === first.mainFrame()) {
      visited.push(frame.url());
    }
  });
  const text = await mailbox.waitFor(editor.email, 'invited');
  await first.goto(Mailbox.link(text, '/invitations/accept'));
  await expect(first.getByRole('heading', { level: 1, name: 'Sign in to Lattice' })).toBeVisible();
  await first.getByRole('link', { name: 'Create an account' }).click();
  await submitRegistration(first, editor);

  // Verify in a second tab; the first tab goes on without a reload.
  const second = await invitee.newPage();
  await confirmEmail(second, mailbox, editor);
  await first.getByRole('link', { name: 'Go to sign in' }).click();
  await submitSignIn(first, editor);
  await expect(first.getByRole('heading', { level: 1, name: 'Join the workspace' })).toBeVisible();
  await first.getByRole('button', { name: 'Accept invitation' }).click();
  await expect(first.getByRole('heading', { level: 1, name: /^You joined / })).toBeVisible();

  // The token is only ever in the first address; no later URL (query or fragment) carries it.
  expect.soft(visited.slice(1).filter((url) => /token/iu.test(url))).toEqual([]);
  expect(second.url()).not.toContain('token');

  // Editor-level interface: no owner-only tabs, no member management.
  await first.getByRole('link', { name: 'Open workspace' }).click();
  await expect(tab(first, 'Overview')).toBeVisible();
  await expect(tab(first, 'Members')).toBeVisible();
  await expect(tab(first, 'Invitations')).toHaveCount(0);
  await expect(tab(first, 'Settings')).toHaveCount(0);
  await openMembers(first, slug);
  await expect(first.getByRole('button', { name: 'Leave' })).toBeVisible();
  await expect(first.getByRole('link', { name: 'Invite people' })).toHaveCount(0);
  await first.goto(`/workspaces/${slug}/invitations`);
  await expect(first.getByText(/only owners/i)).toBeVisible();

  // The owner sees the new member.
  await openMembers(page, slug);
  await expect(page.getByRole('button', { name: `Actions for ${editor.name}` })).toBeVisible();
});

test('the owner changes a role, removes a member and meets the last-owner rule', async ({
  page,
  openContext,
  mailbox,
  address,
}) => {
  const owner = person(address('olga'), 'Olga Owner');
  const editor = person(address('eddie'), 'Eddie Editor');
  const partner = person(address('paula'), 'Paula Partner');
  await createVerifiedUser(page, mailbox, owner);
  const workspaceName = `Forge ${Date.now().toString(36)}`;
  const slug = await createWorkspace(page, workspaceName);

  const editorPage = await addMember({
    ownerPage: page,
    slug,
    member: editor,
    role: 'Editor',
    mailbox,
    openContext,
  });
  const partnerPage = await addMember({
    ownerPage: page,
    slug,
    member: partner,
    role: 'Editor',
    mailbox,
    openContext,
  });

  // Role change: editor -> viewer. Viewers have no owner-only tabs either.
  await openMembers(page, slug);
  await page.getByRole('button', { name: `Actions for ${editor.name}` }).click();
  await page.getByRole('menuitem', { name: 'Make viewer' }).click();
  await expect(page.getByRole('listitem').filter({ hasText: editor.name })).toContainText('Viewer');
  await openMembers(editorPage, slug);
  await expect(tab(editorPage, 'Invitations')).toHaveCount(0);
  await expect(tab(editorPage, 'Settings')).toHaveCount(0);

  // Removal needs confirmation.
  await page.getByRole('button', { name: `Actions for ${editor.name}` }).click();
  await page.getByRole('menuitem', { name: 'Remove from workspace' }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /remove/i })
    .click();
  await expect(page.getByRole('button', { name: `Actions for ${editor.name}` })).toHaveCount(0);
  await editorPage.goto(`/workspaces/${slug}`);
  await expect(editorPage.getByRole('heading', { level: 1, name: workspaceName })).toHaveCount(0);

  // Promote the partner to owner; both owners are listed.
  await page.getByRole('button', { name: `Actions for ${partner.name}` }).click();
  await page.getByRole('menuitem', { name: 'Make owner' }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /owner|confirm|promote/i })
    .click();
  await expect(page.getByRole('listitem').filter({ hasText: partner.name })).toContainText('Owner');

  // The partner leaves while the first owner's list is still showing two owners ...
  await openMembers(partnerPage, slug);
  await partnerPage.getByRole('button', { name: `Actions for ${partner.name}` }).click();
  await partnerPage.getByRole('menuitem', { name: 'Leave workspace' }).click();
  await partnerPage.getByRole('dialog').getByRole('button', { name: /leave/i }).click();
  await expect(partnerPage.getByRole('heading', { level: 1, name: 'Workspaces' })).toBeVisible();

  // ... so the stale page lets the last owner try to leave, and the server refuses.
  await page.getByRole('button', { name: `Actions for ${owner.name}` }).click();
  await page.getByRole('menuitem', { name: 'Leave workspace' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /leave/i }).click();
  await expect(page.getByRole('alert')).toContainText(/last owner|at least one owner/i);

  // After the reload the interface explains the rule and offers no way out.
  await expect(page.getByText(/only owner/i)).toBeVisible();
});

test('owner-only pages stay hidden from a viewer who opens the address directly', async ({
  page,
  openContext,
  mailbox,
  address,
}) => {
  const owner = person(address('olga'), 'Olga Owner');
  const viewer = person(address('vera'), 'Vera Viewer');
  await createVerifiedUser(page, mailbox, owner);
  const slug = await createWorkspace(page, `Hall ${Date.now().toString(36)}`);
  const viewerPage = await addMember({
    ownerPage: page,
    slug,
    member: viewer,
    role: 'Viewer',
    mailbox,
    openContext,
  });

  for (const section of ['invitations', 'settings']) {
    await viewerPage.goto(`/workspaces/${slug}/${section}`);
    await expect(viewerPage.getByText(/only owners/i)).toBeVisible();
  }
  await expect(tab(viewerPage, 'Invitations')).toHaveCount(0);
  await expect(tab(viewerPage, 'Settings')).toHaveCount(0);

  // A person who is not a member sees nothing: the workspace does not exist for them.
  const stranger = person(address('sam'), 'Sam Stranger');
  const strangerPage = await (await openContext()).newPage();
  await register(strangerPage, stranger);
  await confirmEmail(strangerPage, mailbox, stranger);
  await signIn(strangerPage, stranger);
  await strangerPage.goto(`/workspaces/${slug}`);
  await expect(strangerPage.getByRole('heading', { level: 1, name: /Hall/ })).toHaveCount(0);
});
