import { type Page, type WebSocketRoute } from '@playwright/test';

import { disposeAll, getSnapshot, type Session } from './support/api';
import {
  addChildWithKeys,
  deleteWithKeys,
  editTextWithKeys,
  canvasNodes,
  node,
  nodeByText,
  openEditor,
  snapshotNodes,
  syncStatus,
  textEditor,
  waitUntilSaved,
} from './support/editor';
import { expect, test } from './support/fixtures';
import { sharedMap } from './support/seed';

/**
 * Waits until every page has no queued change, has confirmed the server's current map version
 * (`data-map-version` on the editor) and draws exactly the server's live nodes. Polls; no sleeps.
 */
async function expectConverged(
  session: Session,
  mapId: string,
  pages: Page[],
  timeout = 20_000,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const snapshot = await getSnapshot(session, mapId);
        const expected = snapshotNodes(snapshot);
        const states = await Promise.all(
          pages.map(async (page) => {
            const editor = page.locator('.editor');
            return {
              version: Number(await editor.getAttribute('data-map-version')),
              pending: Number(await editor.getAttribute('data-pending')),
              nodes: await canvasNodes(page),
            };
          }),
        );
        return states.map((state) => ({
          versionMatches: state.version === snapshot.version,
          pending: state.pending,
          nodesMatch: JSON.stringify(sorted(state.nodes)) === JSON.stringify(sorted(expected)),
        }));
      },
      { timeout },
    )
    .toEqual(pages.map(() => ({ versionMatches: true, pending: 0, nodesMatch: true })));
  for (const page of pages) {
    await waitUntilSaved(page, timeout);
  }
}

function sorted(nodes: Record<string, string>): [string, string][] {
  return Object.entries(nodes).sort(([a], [b]) => a.localeCompare(b));
}

test('two people edit the same map with the keyboard and converge', async ({
  page,
  openContext,
  mailbox,
  address,
}) => {
  const { owner, editor, slug, title, map, id } = await sharedMap(mailbox, address);
  const second = await (await openContext()).newPage();
  await openEditor(page, owner.account, slug, map.id, title);
  await openEditor(second, editor.account, slug, map.id, title);

  // Interleaved edits from both sides, without waiting for the other side in between.
  await addChildWithKeys(page, id('Research'), 'Desk research');
  await editTextWithKeys(second, id('Launch'), 'Public launch');
  await deleteWithKeys(page, id('Analytics'));
  await addChildWithKeys(second, id('Design'), 'Style guide');
  await editTextWithKeys(page, id('Wireframes'), 'Low-fi wireframes');

  await expectConverged(owner, map.id, [page, second]);
  for (const tab of [page, second]) {
    await expect(nodeByText(tab, 'Desk research')).toHaveCount(1);
    await expect(nodeByText(tab, 'Style guide')).toHaveCount(1);
    await expect(nodeByText(tab, 'Public launch')).toHaveCount(1);
    await expect(node(tab, id('Analytics'))).toHaveCount(0);
  }

  // Undo is per person: the owner's last change (the wireframes text) is reverted everywhere,
  // the editor's changes stay.
  await page.keyboard.press('ControlOrMeta+z');
  await expect(node(page, id('Wireframes')).locator('text.label')).toHaveText('Wireframes');
  await expectConverged(owner, map.id, [page, second]);
  for (const tab of [page, second]) {
    await expect(node(tab, id('Wireframes')).locator('text.label')).toHaveText('Wireframes');
    await expect(nodeByText(tab, 'Style guide')).toHaveCount(1);
  }
  // Redo brings it back.
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(node(page, id('Wireframes')).locator('text.label')).toHaveText('Low-fi wireframes');
  await expectConverged(owner, map.id, [page, second]);
  await expect(node(second, id('Wireframes')).locator('text.label')).toHaveText(
    'Low-fi wireframes',
  );

  // Escape cancels an edit: nothing is sent and the text stays.
  await editCancelled(second, id('Surveys'));
  await expectConverged(owner, map.id, [page, second]);
  await expect(node(page, id('Surveys')).locator('text.label')).toHaveText('Surveys');
  await disposeAll(owner, editor);
});

async function editCancelled(page: Page, id: string): Promise<void> {
  await node(page, id).click();
  await page.keyboard.press('F2');
  const box = textEditor(page);
  await expect(box).toBeFocused();
  await box.fill('Never saved');
  await page.keyboard.press('Escape');
  await expect(box).toBeHidden();
  await expect(node(page, id).locator('text.label')).toHaveText('Surveys');
}

test('a connection lost in the middle of editing reconnects and converges', async ({
  page,
  openContext,
  mailbox,
  address,
}) => {
  const { owner, editor, slug, title, map, id } = await sharedMap(mailbox, address);

  // The owner's map socket runs through a pass-through route the test can cut and refuse.
  let refuse = false;
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/maps\/[0-9a-f-]+\/\?ticket=/u, (socket) => {
    if (refuse) {
      void socket.close({ code: 1011, reason: 'test: refused' });
      return;
    }
    socket.connectToServer();
    sockets.push(socket);
  });

  const second = await (await openContext()).newPage();
  await openEditor(page, owner.account, slug, map.id, title);
  await openEditor(second, editor.account, slug, map.id, title);
  expect(sockets.length).toBeGreaterThan(0);

  // Cut the connection and refuse new ones while both people keep editing.
  refuse = true;
  for (const socket of sockets.splice(0)) {
    await socket.close({ code: 1011, reason: 'test: cut' });
  }
  await expect(page.getByRole('status').filter({ hasText: /Reconnecting|offline/u })).toBeVisible();

  await addChildWithKeys(page, id('Launch'), 'Offline idea');
  await editTextWithKeys(page, id('Interviews'), 'User interviews');
  await expect(syncStatus(page)).toHaveText('Changes waiting to sync');
  await expect(
    page.getByRole('status').filter({ hasText: /changes? (is|are) kept/u }),
  ).toBeVisible();

  await addChildWithKeys(second, id('Research'), 'Meanwhile online');
  await editTextWithKeys(second, id('Surveys'), 'Online surveys');
  await waitUntilSaved(second);
  // The cut-off page does not see the other person's change yet.
  await expect(nodeByText(page, 'Meanwhile online')).toHaveCount(0);

  // Let the connection back in: the queued changes are sent and the missed ones caught up.
  refuse = false;
  // The reconnect backoff may have grown while connections were refused.
  await expectConverged(owner, map.id, [page, second], 45_000);
  for (const tab of [page, second]) {
    for (const text of ['Offline idea', 'User interviews', 'Meanwhile online', 'Online surveys']) {
      await expect(nodeByText(tab, text)).toHaveCount(1);
    }
  }
  await disposeAll(owner, editor);
});
