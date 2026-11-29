import { disposeAll } from './support/api';
import { canvasHost, expectSelected, node, openEditor, select, toggle } from './support/editor';
import { expect, test } from './support/fixtures';
import { sharedMap } from './support/seed';

/** The command palette (spec 5.5, Ctrl/Cmd+K): search nodes and jump to one. */

test('Ctrl/Cmd+K searches nodes, jumps into a folded branch and returns focus', async ({
  page,
  mailbox,
  address,
}) => {
  const { owner, editor, slug, title, map, id } = await sharedMap(mailbox, address);
  await openEditor(page, owner.account, slug, map.id, title);

  // Fold Design: Usability test is no longer drawn.
  await toggle(page, id('Design'));
  await expect(node(page, id('Usability test'))).toHaveCount(0);

  await select(page, id('Launch'));
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Jump to a node' });
  await expect(palette).toBeVisible();
  const search = palette.getByRole('combobox', { name: 'Search nodes' });
  await expect(search).toBeFocused();
  await search.fill('usab');
  const options = palette.getByRole('option');
  await expect(options).toHaveCount(1);
  await expect(options.first()).toContainText('Usability test');
  await expect(options.first()).toContainText('in a folded branch');
  await page.keyboard.press('Enter');
  await expect(palette).toBeHidden();

  // The branch above it opens, the node is selected and focus is back where it was.
  await expect(node(page, id('Usability test'))).toHaveCount(1);
  await expectSelected(page, id('Usability test'));
  await expect(canvasHost(page)).toBeFocused();
  // The chosen node is on screen.
  const frame = await page.locator('app-map-canvas svg.surface').boundingBox();
  const box = await node(page, id('Usability test')).locator('rect.box').boundingBox();
  expect(frame && box).toBeTruthy();
  if (frame && box) {
    expect(box.x).toBeGreaterThanOrEqual(frame.x);
    expect(box.y).toBeGreaterThanOrEqual(frame.y);
    expect(box.x + box.width).toBeLessThanOrEqual(frame.x + frame.width);
    expect(box.y + box.height).toBeLessThanOrEqual(frame.y + frame.height);
  }

  // Arrow keys move through several results; Enter picks the active one.
  await page.keyboard.press('ControlOrMeta+k');
  await expect(palette).toBeVisible();
  await search.fill('s');
  await expect(options.first()).toBeVisible();
  expect(await options.count()).toBeGreaterThan(1);
  // The list starts on its best match.
  const firstId = await options.first().getAttribute('id');
  await expect(search).toHaveAttribute('aria-activedescendant', firstId ?? '');
  await page.keyboard.press('ArrowDown');
  await expect(search).not.toHaveAttribute('aria-activedescendant', firstId ?? '');
  const activeId = await search.getAttribute('aria-activedescendant');
  expect(activeId).toBe(await options.nth(1).getAttribute('id'));
  const chosen =
    (await page
      .locator(`[id="${activeId ?? ''}"]`)
      .locator('.label')
      .textContent()) ?? '';
  await page.keyboard.press('Enter');
  await expect(palette).toBeHidden();
  await expect(page.locator('g.node.is-selected text.label')).toHaveText(chosen.trim());

  // No match, then Esc: the palette closes and the selection stays.
  await page.getByRole('button', { name: 'Search nodes' }).click();
  await expect(palette).toBeVisible();
  await search.fill('nothing like this');
  await expect(options).toHaveCount(0);
  await expect(palette.getByText('No node matches “nothing like this”.').first()).toBeAttached();
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();
  await expect(page.locator('g.node.is-selected text.label')).toHaveText(chosen.trim());
  await disposeAll(owner, editor);
});
