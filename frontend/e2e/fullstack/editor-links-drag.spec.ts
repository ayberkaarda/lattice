import { disposeAll, getSnapshot } from './support/api';
import {
  canvasHost,
  dragNode,
  expectConverged,
  hint,
  node,
  nodeCentre,
  openEditor,
  select,
} from './support/editor';
import { expect, test } from './support/fixtures';
import { sharedMap } from './support/seed';

/** Cross-links (L) and drag-and-drop reparenting (spec 5.5), checked on the server. */

function linkPairs(links: { source_id: string; target_id: string }[]): string[] {
  return links.map((link) => `${link.source_id}->${link.target_id}`).sort();
}

test('link mode links by click and by keyboard, Esc cancels, undo removes a link', async ({
  page,
  mailbox,
  address,
}) => {
  const { owner, editor, slug, title, map, id } = await sharedMap(mailbox, address);
  await openEditor(page, owner.account, slug, map.id, title);
  const drawnLinks = page.locator('app-map-canvas path.link:not(.link-draft)');

  // L, then click the target.
  await select(page, id('Interviews'));
  await page.keyboard.press('l');
  await expect(canvasHost(page)).toHaveAttribute('data-link-mode', '');
  await expect(hint(page)).toContainText('Link mode');
  await node(page, id('Wireframes')).click();
  await expect(hint(page)).toHaveText('Link added.');
  await expect(canvasHost(page)).not.toHaveAttribute('data-link-mode', '');
  await expect(drawnLinks).toHaveCount(1);

  // L, pick the target with the arrows, Enter links.
  await select(page, id('Launch'));
  await page.keyboard.press('L');
  await page.keyboard.press('ArrowLeft');
  await expect(hint(page)).toContainText(`Link to “${title}”`);
  await page.keyboard.press('Enter');
  await expect(hint(page)).toHaveText('Link added.');
  await expect(drawnLinks).toHaveCount(2);

  await expectConverged(owner, map.id, [page]);
  let snapshot = await getSnapshot(owner, map.id);
  expect(linkPairs(snapshot.links)).toEqual(
    [`${id('Interviews')}->${id('Wireframes')}`, `${id('Launch')}->${id('root')}`].sort(),
  );

  // Esc leaves link mode without linking anything.
  const version = snapshot.version;
  await select(page, id('Surveys'));
  await page.keyboard.press('l');
  await page.keyboard.press('ArrowLeft');
  await expect(hint(page)).toContainText('Link to “Research”');
  await page.keyboard.press('Escape');
  await expect(canvasHost(page)).not.toHaveAttribute('data-link-mode', '');
  await expect(hint(page)).toBeHidden();
  // Linking a node to itself is refused with a hint, and so is nothing at all.
  await select(page, id('Surveys'));
  await page.keyboard.press('l');
  await page.keyboard.press('Enter');
  await expect(hint(page)).toContainText('Use the arrow keys');
  await node(page, id('Surveys')).click();
  await expect(hint(page)).toHaveText('Pick a different node to link to.');
  await page.keyboard.press('Escape');
  await expect(canvasHost(page)).not.toHaveAttribute('data-link-mode', '');
  await expectConverged(owner, map.id, [page]);
  expect((await getSnapshot(owner, map.id)).version).toBe(version);
  await expect(drawnLinks).toHaveCount(2);

  // Undo removes the last link (Launch -> root) for everyone; redo puts it back.
  await page.keyboard.press('ControlOrMeta+z');
  await expect(drawnLinks).toHaveCount(1);
  await expectConverged(owner, map.id, [page]);
  snapshot = await getSnapshot(owner, map.id);
  expect(linkPairs(snapshot.links)).toEqual([`${id('Interviews')}->${id('Wireframes')}`]);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(drawnLinks).toHaveCount(2);
  await expectConverged(owner, map.id, [page]);
  expect((await getSnapshot(owner, map.id)).links).toHaveLength(2);
  await disposeAll(owner, editor);
});

test('dragging a node onto another reparents it; a drop into its own branch is refused', async ({
  page,
  mailbox,
  address,
}) => {
  const { owner, editor, slug, title, map, id } = await sharedMap(mailbox, address);
  await openEditor(page, owner.account, slug, map.id, title);
  const parentOf = async (text: string): Promise<string | null | undefined> =>
    (await getSnapshot(owner, map.id)).nodes.find((row) => row.id === id(text))?.parent_id;

  // Launch (a child of the root) onto Design: it becomes Design's last child, one node.move.
  const before = (await getSnapshot(owner, map.id)).version;
  await dragNode(page, id('Launch'), id('Design'), async () => {
    await expect(page.locator('app-map-canvas rect.drop')).not.toHaveClass(/is-invalid/u);
  });
  await expectConverged(owner, map.id, [page]);
  expect(await parentOf('Launch')).toBe(id('Design'));
  const snapshot = await getSnapshot(owner, map.id);
  expect(snapshot.version).toBe(before + 1);
  const designChildren = snapshot.nodes
    .filter((row) => row.parent_id === id('Design'))
    .sort((a, b) => (a.position < b.position ? -1 : 1))
    .map((row) => row.text);
  expect(designChildren).toEqual(['Wireframes', 'Prototype', 'Launch']);
  await expect(node(page, id('Launch'))).toHaveClass(/is-selected/u);

  // Design onto Usability test, which is inside Design's own branch: refused, nothing sent.
  await dragNode(page, id('Design'), id('Usability test'), async () => {
    await expect(page.locator('app-map-canvas rect.drop')).toHaveClass(/is-invalid/u);
    await expect(hint(page)).toHaveText('A node cannot move into its own branch.');
  });
  await expect(hint(page)).toHaveText('A node cannot move into its own branch.');
  await expect(page.locator('app-map-canvas rect.drop')).toHaveCount(0);
  await expectConverged(owner, map.id, [page]);
  expect((await getSnapshot(owner, map.id)).version).toBe(before + 1);
  expect(await parentOf('Design')).toBe(id('root'));

  // The root does not move.
  const root = await nodeCentre(page, id('root'));
  await page.mouse.move(root.x, root.y);
  await page.mouse.down();
  await page.mouse.move(root.x + 40, root.y + 40, { steps: 4 });
  await expect(hint(page)).toHaveText('The central node stays where it is.');
  await expect(node(page, id('root'))).not.toHaveClass(/is-dragging/u);
  await page.mouse.up();

  // Undo puts Launch back under the root.
  await canvasHost(page).focus();
  await page.keyboard.press('ControlOrMeta+z');
  await expectConverged(owner, map.id, [page]);
  expect(await parentOf('Launch')).toBe(id('root'));
  await disposeAll(owner, editor);
});
