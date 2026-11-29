import { addNode, disposeAll, getSnapshot, submit } from './support/api';
import {
  canvasNodes,
  expectCanvasNodes,
  expectEditorReady,
  node,
  openEditor,
  presenceChip,
  snapshotNodes,
  toggle,
} from './support/editor';
import { expect, test } from './support/fixtures';
import { sharedMap } from './support/seed';

test('two people open the same map, see each other and receive live changes', async ({
  page,
  openContext,
  mailbox,
  address,
}) => {
  const shared = await sharedMap(mailbox, address);
  const { owner, editor, slug, title, map, id } = shared;
  const second = await (await openContext()).newPage();

  await openEditor(page, owner.account, slug, map.id, title);
  await expect(page).toHaveTitle(`${title} – Lattice`);
  const expected = snapshotNodes(await getSnapshot(owner, map.id));
  await expectCanvasNodes(page, expected);

  await openEditor(second, editor.account, slug, map.id, title);
  await expectCanvasNodes(second, expected);

  // Presence: each side lists the other person, never itself.
  await expect(presenceChip(page, editor.account.name)).toBeVisible();
  await expect(presenceChip(second, owner.account.name)).toBeVisible();
  await expect(presenceChip(page, owner.account.name)).toHaveCount(0);
  await expect(presenceChip(second, editor.account.name)).toHaveCount(0);

  // Changes committed elsewhere (here through REST as the editor) reach both open pages live.
  const added = await addNode(editor, map.id, id('Launch'), 'Press kit');
  await submit(editor, map.id, 'node.update_text', {
    node_id: id('Surveys'),
    text: 'Field surveys',
    prev_version: 1,
  });
  const live = snapshotNodes(await getSnapshot(owner, map.id));
  expect(live[added]).toBe('Press kit');
  await expectCanvasNodes(page, live);
  await expectCanvasNodes(second, live);

  // The second person leaves: their face disappears from the first page.
  await second.close();
  await expect(presenceChip(page, editor.account.name)).toHaveCount(0, { timeout: 30_000 });
  await disposeAll(owner, editor);
});

test('folding a branch is personal and survives a reload', async ({
  page,
  openContext,
  mailbox,
  address,
}) => {
  const { owner, editor, slug, title, map, id } = await sharedMap(mailbox, address);
  const second = await (await openContext()).newPage();
  const all = snapshotNodes(await getSnapshot(owner, map.id));
  const research = ['Interviews', 'Surveys', 'Analytics'].map((text) => id(text));
  const design = ['Wireframes', 'Prototype', 'Usability test'].map((text) => id(text));
  const without = (hidden: string[]): Record<string, string> =>
    Object.fromEntries(Object.entries(all).filter(([key]) => !hidden.includes(key)));

  await openEditor(page, owner.account, slug, map.id, title);
  await openEditor(second, editor.account, slug, map.id, title);
  await expectCanvasNodes(page, all);
  await expectCanvasNodes(second, all);

  await toggle(page, id('Research'));
  await expect(page.locator(`[data-toggle-id="${id('Research')}"]`)).toHaveClass(/is-collapsed/u);
  await expectCanvasNodes(page, without(research));
  await toggle(second, id('Design'));
  await expectCanvasNodes(second, without(design));

  // Neither fold reaches the other person.
  await expectCanvasNodes(page, without(research));
  expect(Object.keys(await canvasNodes(second))).toEqual(expect.arrayContaining(research));

  // The fold is stored per user: a reload keeps it, and the other side is still unaffected.
  await page.reload();
  await expectEditorReady(page, title);
  await expectCanvasNodes(page, without(research));
  await second.reload();
  await expectEditorReady(second, title);
  await expectCanvasNodes(second, without(design));

  await toggle(page, id('Research'));
  await expectCanvasNodes(page, all);
  await expect(node(page, id('Interviews'))).toBeVisible();
  await disposeAll(owner, editor);
});
