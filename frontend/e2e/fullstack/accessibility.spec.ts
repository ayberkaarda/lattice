import { PASSWORD } from './support/env';
import { SCHEMES, expectNoViolations } from './support/axe';
import { expect, test } from './support/fixtures';
import { createVerifiedUser, createWorkspace, invite } from './support/ui';

test('the main workspace screens have no accessibility violations in light and dark', async ({
  page,
  mailbox,
  address,
}) => {
  const owner = { email: address('axel'), name: 'Axel Access', password: PASSWORD };
  await createVerifiedUser(page, mailbox, owner);
  const slug = await createWorkspace(page, `Access ${Date.now().toString(36)}`);
  await invite(page, slug, address('pending'), 'Viewer');

  const screens: { label: string; path: string; ready: () => Promise<void> }[] = [
    {
      label: 'workspace list',
      path: '/workspaces',
      ready: () =>
        expect(page.getByRole('heading', { level: 1, name: 'Workspaces' })).toBeVisible(),
    },
    {
      label: 'new workspace',
      path: '/workspaces/new',
      ready: () =>
        expect(page.getByRole('heading', { level: 1, name: 'New workspace' })).toBeVisible(),
    },
    {
      label: 'overview',
      path: `/workspaces/${slug}`,
      ready: () => expect(page.getByRole('heading', { level: 2, name: 'Your role' })).toBeVisible(),
    },
    {
      label: 'members',
      path: `/workspaces/${slug}/members`,
      ready: () =>
        expect(page.getByRole('button', { name: `Actions for ${owner.name}` })).toBeVisible(),
    },
    {
      label: 'invitations',
      path: `/workspaces/${slug}/invitations`,
      ready: () =>
        expect(page.getByRole('heading', { level: 2, name: 'Pending invitations' })).toBeVisible(),
    },
    {
      label: 'settings',
      path: `/workspaces/${slug}/settings`,
      ready: () =>
        expect(page.getByRole('heading', { level: 2, name: 'Delete workspace' })).toBeVisible(),
    },
    {
      label: 'account',
      path: '/account',
      ready: () =>
        expect(page.getByRole('heading', { level: 1, name: 'Account settings' })).toBeVisible(),
    },
  ];

  for (const scheme of SCHEMES) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const screen of screens) {
      await page.goto(screen.path);
      await screen.ready();
      await expectNoViolations(page, `${screen.label} (${scheme})`);
    }
  }
});
