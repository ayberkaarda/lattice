import { type Page } from '@playwright/test';

import { addMember, createWorkspace, registerVerified } from './support/api';
import { SCHEMES, expectNoViolations } from './support/axe';
import { PASSWORD } from './support/env';
import { expect, test } from './support/fixtures';
import { accountMenu, signIn } from './support/ui';

function tab(page: Page, name: string): ReturnType<Page['getByRole']> {
  return page.getByRole('link', { name, exact: true });
}

async function openMembers(page: Page, slug: string): Promise<void> {
  await page.goto(`/workspaces/${slug}/members`);
  await expect(page.getByRole('heading', { level: 2, name: 'Members' })).toBeVisible();
}

function row(page: Page, name: string): ReturnType<Page['getByRole']> {
  return page.getByRole('listitem').filter({ hasText: name });
}

test('an owner hands ownership to an editor and keeps the viewer role', async ({
  page,
  openContext,
  mailbox,
  address,
}) => {
  const owner = await registerVerified(mailbox, {
    email: address('olga'),
    name: 'Olga Owner',
    password: PASSWORD,
  });
  const editor = await registerVerified(mailbox, {
    email: address('eddie'),
    name: 'Eddie Editor',
    password: PASSWORD,
  });
  const workspaceName = `Relay ${Date.now().toString(36)}`;
  const slug = await createWorkspace(owner, workspaceName);
  await addMember(owner, slug, editor, mailbox, 'editor');

  await signIn(page, owner.account);
  await expect(accountMenu(page, owner.account)).toBeVisible();
  await openMembers(page, slug);

  // The action sits in the row menu of the other member, not in the owner's own row.
  const trigger = page.getByRole('button', { name: `Actions for ${editor.account.name}` });
  await page.getByRole('button', { name: `Actions for ${owner.account.name}` }).click();
  await expect(page.getByRole('menuitem', { name: 'Leave workspace' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Transfer ownership' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Escape closes the dialog and gives focus back to the row menu button.
  await trigger.click();
  await page.getByRole('menuitem', { name: 'Transfer ownership' }).click();
  const dialog = page.getByRole('dialog', {
    name: `Transfer ownership to ${editor.account.name}?`,
  });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAccessibleDescription(
    `${editor.account.name} becomes an owner of ${workspaceName}. You become an editor and can no longer manage members or settings.`,
  );
  await expect(dialog.getByRole('radio', { name: 'Editor' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await trigger.click();
  await page.getByRole('menuitem', { name: 'Transfer ownership' }).click();
  await expect(dialog).toContainText('You become an editor');
  for (const scheme of SCHEMES) {
    await page.emulateMedia({ colorScheme: scheme });
    await expectNoViolations(page, `transfer dialog (${scheme})`);
  }
  await page.emulateMedia({ colorScheme: 'light' });

  await dialog.getByRole('radio', { name: 'Viewer' }).check();
  await expect(dialog).toContainText('You become a viewer');
  await dialog.getByRole('button', { name: 'Transfer ownership' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByText(`${editor.account.name} is now an owner. You are now Viewer.`),
  ).toBeVisible();

  // The previous owner loses owner controls at once, without a reload.
  await expect(row(page, editor.account.name)).toContainText('Owner');
  await expect(row(page, owner.account.name)).toContainText('Viewer');
  await expect(page.getByRole('button', { name: /^Actions for / })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Invite people' })).toHaveCount(0);
  await expect(tab(page, 'Settings')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Leave' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'Members' })).toBeFocused();

  // After a reload the server agrees.
  await openMembers(page, slug);
  await expect(row(page, owner.account.name)).toContainText('Viewer');
  await expect(tab(page, 'Invitations')).toHaveCount(0);

  // The new owner sees owner controls.
  const recipient = await (await openContext()).newPage();
  await signIn(recipient, editor.account);
  await expect(accountMenu(recipient, editor.account)).toBeVisible();
  await openMembers(recipient, slug);
  await expect(row(recipient, editor.account.name)).toContainText('Owner');
  await expect(recipient.getByRole('link', { name: 'Invite people' })).toBeVisible();
  await expect(tab(recipient, 'Settings')).toBeVisible();
  await expect(
    recipient.getByRole('button', { name: `Actions for ${owner.account.name}` }),
  ).toBeVisible();
});
