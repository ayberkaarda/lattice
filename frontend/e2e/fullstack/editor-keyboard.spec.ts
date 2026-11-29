import { disposeAll, getSnapshot } from './support/api';
import {
  canvasHost,
  expectConverged,
  expectEditorReady,
  expectSelected,
  node,
  nodeByText,
  openEditor,
  select,
  textEditor,
} from './support/editor';
import { expect, test } from './support/fixtures';
import { sharedMap } from './support/seed';

/** Spec 5.5 keyboard map, end to end against the real stack: every change is checked on the server. */

test('arrow keys move the selection through the tree', async ({ page, mailbox, address }) => {
  const { owner, editor, slug, title, map, id } = await sharedMap(mailbox, address);
  await openEditor(page, owner.account, slug, map.id, title);

  await select(page, id('root'));
  await page.keyboard.press('ArrowRight');
  await expectSelected(page, id('Research'));
  await page.keyboard.press('ArrowDown');
  await expectSelected(page, id('Design'));
  await page.keyboard.press('ArrowRight');
  await expectSelected(page, id('Wireframes'));
  await page.keyboard.press('ArrowDown');
  await expectSelected(page, id('Prototype'));
  await page.keyboard.press('ArrowRight');
  await expectSelected(page, id('Usability test'));
  await page.keyboard.press('ArrowLeft');
  await expectSelected(page, id('Prototype'));
  await page.keyboard.press('ArrowUp');
  await expectSelected(page, id('Wireframes'));
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expectSelected(page, id('root'));
  await disposeAll(owner, editor);
});

test('Tab, Enter, Shift+Enter, F2 and Esc create and edit nodes; Esc then Tab leaves the canvas', async ({
  page,
  mailbox,
  address,
}) => {
  const { owner, editor, slug, title, map, id } = await sharedMap(mailbox, address);
  await openEditor(page, owner.account, slug, map.id, title);

  // Tab: a child of the selected node, in edit mode.
  await select(page, id('Launch'));
  await page.keyboard.press('Tab');
  await expect(textEditor(page)).toBeFocused();
  await page.keyboard.type('Press kit');
  await page.keyboard.press('Enter');
  await expect(textEditor(page)).toBeHidden();
  const pressKit = nodeByText(page, 'Press kit');
  await expect(pressKit).toHaveCount(1);
  await expect(pressKit).toHaveClass(/is-selected/u);

  // Enter on a selected node: a sibling after it; Shift+Enter adds a line inside the text.
  await page.keyboard.press('Enter');
  await expect(textEditor(page)).toBeFocused();
  await page.keyboard.type('Launch event');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('in Berlin');
  await expect(textEditor(page)).toHaveValue('Launch event\nin Berlin');
  await page.keyboard.press('Enter');
  await expect(textEditor(page)).toBeHidden();

  // F2 edits the selected node; Esc cancels without sending anything.
  await select(page, id('Surveys'));
  await page.keyboard.press('F2');
  await expect(textEditor(page)).toBeFocused();
  await textEditor(page).fill('Never sent');
  await page.keyboard.press('Escape');
  await expect(textEditor(page)).toBeHidden();
  await expect(node(page, id('Surveys')).locator('text.label')).toHaveText('Surveys');
  await expect(canvasHost(page)).toBeFocused();

  await expectConverged(owner, map.id, [page]);
  const snapshot = await getSnapshot(owner, map.id);
  const byText = new Map(snapshot.nodes.map((row) => [row.text, row]));
  const kit = byText.get('Press kit');
  const event = byText.get('Launch event\nin Berlin');
  expect(kit?.parent_id).toBe(id('Launch'));
  expect(event?.parent_id).toBe(id('Launch'));
  expect(byText.get('Surveys')?.id).toBe(id('Surveys'));
  expect(byText.has('Never sent')).toBe(false);

  // No keyboard trap (WCAG 2.1.2): Esc clears the selection, then Tab moves focus on and
  // Shift+Tab comes back to the canvas.
  await expect(canvasHost(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('g.node.is-selected')).toHaveCount(0);
  await page.keyboard.press('Tab');
  await expect(canvasHost(page)).not.toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(canvasHost(page)).toBeFocused();
  await disposeAll(owner, editor);
});

test('Space folds a branch for this person only and unfolds it again', async ({
  page,
  mailbox,
  address,
}) => {
  const { owner, editor, slug, title, map, id } = await sharedMap(mailbox, address);
  await openEditor(page, owner.account, slug, map.id, title);

  await select(page, id('Research'));
  await page.keyboard.press('Space');
  for (const child of ['Interviews', 'Surveys', 'Analytics']) {
    await expect(node(page, id(child))).toHaveCount(0);
  }
  await expect(page.locator(`[data-toggle-id="${id('Research')}"]`)).toHaveClass(/is-collapsed/u);
  // Folding is view state, not an operation: the map version does not move.
  const version = (await getSnapshot(owner, map.id)).version;
  await page.reload();
  await expectEditorReady(page, title);
  await expect(node(page, id('Research'))).toHaveCount(1);
  await expect(node(page, id('Interviews'))).toHaveCount(0);

  await select(page, id('Research'));
  await page.keyboard.press('Space');
  for (const child of ['Interviews', 'Surveys', 'Analytics']) {
    await expect(node(page, id(child))).toHaveCount(1);
  }
  expect((await getSnapshot(owner, map.id)).version).toBe(version);
  await disposeAll(owner, editor);
});

test('Delete asks before removing more than five nodes, and undo and redo restore and repeat it', async ({
  page,
  mailbox,
  address,
}) => {
  const { owner, editor, slug, title, map, id } = await sharedMap(mailbox, address);
  await openEditor(page, owner.account, slug, map.id, title);

  // A small branch goes at once (Prototype + Usability test).
  await select(page, id('Prototype'));
  await page.keyboard.press('Delete');
  await expect(node(page, id('Prototype'))).toHaveCount(0);
  await expect(node(page, id('Usability test'))).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Grow Research to six nodes, then delete it: a confirmation first.
  for (const text of ['Desk research', 'Field notes']) {
    await select(page, id('Research'));
    await page.keyboard.press('Tab');
    await textEditor(page).fill(text);
    await page.keyboard.press('Enter');
    await expect(nodeByText(page, text)).toHaveCount(1);
  }
  await select(page, id('Research'));
  await page.keyboard.press('Delete');
  const dialog = page.getByRole('dialog', { name: 'Delete 6 nodes?' });
  await expect(dialog).toBeVisible();
  // Focus starts on the safe choice; cancelling deletes nothing.
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(node(page, id('Research'))).toHaveCount(1);

  await select(page, id('Research'));
  await page.keyboard.press('Backspace');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(node(page, id('Research'))).toHaveCount(0);
  await expect(nodeByText(page, 'Desk research')).toHaveCount(0);
  await expectConverged(owner, map.id, [page]);
  let texts = (await getSnapshot(owner, map.id)).nodes.map((row) => row.text);
  expect(texts).not.toContain('Research');
  expect(texts).not.toContain('Field notes');

  // Undo brings the whole branch back for everyone; redo deletes it again.
  await page.keyboard.press('ControlOrMeta+z');
  for (const child of ['Research', 'Interviews', 'Surveys', 'Analytics']) {
    await expect(node(page, id(child))).toHaveCount(1);
  }
  await expect(nodeByText(page, 'Desk research')).toHaveCount(1);
  await expectConverged(owner, map.id, [page]);
  texts = (await getSnapshot(owner, map.id)).nodes.map((row) => row.text);
  expect(texts).toEqual(expect.arrayContaining(['Research', 'Desk research', 'Field notes']));

  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(node(page, id('Research'))).toHaveCount(0);
  await expectConverged(owner, map.id, [page]);
  texts = (await getSnapshot(owner, map.id)).nodes.map((row) => row.text);
  expect(texts).not.toContain('Research');
  // The earlier small delete is still in place.
  expect(texts).not.toContain('Prototype');
  await disposeAll(owner, editor);
});
