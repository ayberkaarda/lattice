import { disposeAll, getSnapshot } from './support/api';
import { axeViolations } from './support/axe';
import {
  canvasHost,
  expectCanvasNodes,
  hint,
  openEditor,
  presenceChip,
  select,
  snapshotNodes,
  textEditor,
} from './support/editor';
import { expect, test } from './support/fixtures';
import { sharedMap } from './support/seed';

test('the editor has no serious accessibility violations and no CSP violations', async ({
  page,
  openContext,
  mailbox,
  address,
}) => {
  const { owner, editor, slug, title, map } = await sharedMap(mailbox, address);
  // A second person on the map, so the presence bar and remote marks are part of the scan.
  const second = await (await openContext()).newPage();
  await openEditor(second, editor.account, slug, map.id, title);

  await openEditor(page, owner.account, slug, map.id, title);
  await expectCanvasNodes(page, snapshotNodes(await getSnapshot(owner, map.id)));
  await expect(presenceChip(page, editor.account.name)).toBeVisible();

  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    expect(
      await axeViolations(page, { seriousOnly: true }),
      `axe on the editor (${scheme})`,
    ).toEqual([]);
  }
  // CSP violations, console errors and server errors are collected by the `problems` fixture,
  // which fails the test when any were seen on either page.
  await disposeAll(owner, editor);
});

test('the editor dialogs, panels and modes have no serious accessibility violations', async ({
  page,
  mailbox,
  address,
}) => {
  const { owner, editor, slug, title, map, id } = await sharedMap(mailbox, address);
  await openEditor(page, owner.account, slug, map.id, title);
  const check = async (label: string): Promise<void> => {
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      expect(
        await axeViolations(page, { seriousOnly: true }),
        `axe on ${label} (${scheme})`,
      ).toEqual([]);
    }
  };

  // The text editor over a node.
  await select(page, id('Launch'));
  await page.keyboard.press('F2');
  await expect(textEditor(page)).toBeFocused();
  await check('the node text editor');
  await page.keyboard.press('Escape');

  // Link mode with a keyboard target and its hint.
  await select(page, id('Launch'));
  await page.keyboard.press('l');
  await page.keyboard.press('ArrowLeft');
  await expect(hint(page)).toBeVisible();
  await check('link mode');
  await page.keyboard.press('Escape');

  const dialogs: { label: string; open: () => Promise<void>; name: string | RegExp }[] = [
    {
      label: 'the command palette',
      open: () => page.keyboard.press('ControlOrMeta+k'),
      name: 'Jump to a node',
    },
    {
      label: 'the shortcut help',
      open: () => page.getByRole('button', { name: 'Keyboard shortcuts' }).click(),
      name: /shortcuts/iu,
    },
    {
      label: 'the export dialog',
      open: () => page.keyboard.press('ControlOrMeta+e'),
      name: 'Export map',
    },
    {
      label: 'the delete confirmation',
      open: async () => {
        // Research and its three children, plus two more: six nodes ask first.
        for (const text of ['Fifth', 'Sixth']) {
          await select(page, id('Research'));
          await page.keyboard.press('Tab');
          await textEditor(page).fill(text);
          await page.keyboard.press('Enter');
          await expect(textEditor(page)).toBeHidden();
        }
        await select(page, id('Research'));
        await page.keyboard.press('Delete');
      },
      name: /^Delete \d+ nodes\?$/u,
    },
  ];
  for (const dialog of dialogs) {
    await canvasHost(page).focus();
    await dialog.open();
    const opened = page.getByRole('dialog', { name: dialog.name });
    await expect(opened).toBeVisible();
    await check(dialog.label);
    await page.keyboard.press('Escape');
    await expect(opened).toBeHidden();
  }

  // The history panel.
  await page.getByRole('button', { name: 'History' }).click();
  await expect(page.getByRole('complementary', { name: 'History' })).toBeVisible();
  await check('the history panel');
  await disposeAll(owner, editor);
});
