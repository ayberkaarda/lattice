import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';

import { disposeAll, getSnapshot } from './support/api';
import { expectCanvasNodes, openEditor, presenceChip, snapshotNodes } from './support/editor';
import { expect, test } from './support/fixtures';
import { sharedMap } from './support/seed';

/** Serious and critical axe findings only (spec 7: none may remain on the editor). */
async function seriousViolations(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  return results.violations
    .filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
    .map(
      (violation) =>
        `${violation.id} (${violation.impact ?? 'n/a'}): ${violation.nodes
          .slice(0, 3)
          .map((target) => target.target.join(' '))
          .join(', ')}`,
    );
}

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
    expect(await seriousViolations(page), `axe on the editor (${scheme})`).toEqual([]);
  }
  // CSP violations, console errors and server errors are collected by the `problems` fixture,
  // which fails the test when any were seen on either page.
  await disposeAll(owner, editor);
});
