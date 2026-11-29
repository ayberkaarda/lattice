import { type Locator, type Page, expect } from '@playwright/test';

import { type Session, type Snapshot, getSnapshot } from './api';
import { type Account, accountMenu, signIn } from './ui';

/**
 * Helpers for the map editor page. The canvas SVG is hidden from assistive technology, so the
 * tests read it through the hooks it renders for every node (`data-node-id`, `data-toggle-id`);
 * everything else uses roles and accessible names.
 */

export function mapPath(slug: string, mapId: string): string {
  return `/workspaces/${slug}/maps/${mapId}`;
}

/** Signs the page in through the UI and opens the map; resolves when the map is ready. */
export async function openEditor(
  page: Page,
  account: Account,
  slug: string,
  mapId: string,
  title: string,
): Promise<void> {
  await signIn(page, account);
  await expect(accountMenu(page, account)).toBeVisible();
  await page.goto(mapPath(slug, mapId));
  await expectEditorReady(page, title);
}

export async function expectEditorReady(page: Page, title: string): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
  await expect(syncStatus(page)).toHaveText(/All changes saved|View only/u);
}

export function syncStatus(page: Page): Locator {
  return page.locator('.sync[role="status"]');
}

export function canvasHost(page: Page): Locator {
  // The focusable host of the canvas (role group, named after the map).
  return page.locator('app-map-canvas[role="group"]');
}

export function node(page: Page, id: string): Locator {
  return page.locator(`g.node[data-node-id="${id}"]`);
}

export function nodeByText(page: Page, text: string): Locator {
  return page.locator('g.node[data-node-id]').filter({
    has: page.locator('text.label', { hasText: new RegExp(`^${escape(text)}$`, 'u') }),
  });
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** The nodes the canvas currently draws, as id -> text (wrapped lines joined by a space). */
export async function canvasNodes(page: Page): Promise<Record<string, string>> {
  return page.locator('g.node[data-node-id]').evaluateAll((elements) => {
    const nodes: Record<string, string> = {};
    for (const element of elements) {
      const lines = Array.from(element.querySelectorAll('text.label tspan'), (line) =>
        line.textContent.trim(),
      );
      nodes[element.getAttribute('data-node-id') ?? ''] = lines.join(' ');
    }
    return nodes;
  });
}

/** The live nodes of a snapshot as id -> text, the same shape as `canvasNodes`. */
export function snapshotNodes(
  snapshot: Snapshot,
  hidden: ReadonlySet<string> = new Set(),
): Record<string, string> {
  const nodes: Record<string, string> = {};
  for (const state of snapshot.nodes) {
    if (!hidden.has(state.id)) {
      nodes[state.id] = state.text.replace(/\s+/gu, ' ').trim();
    }
  }
  return nodes;
}

/** Waits (by polling the DOM, no fixed sleeps) until the canvas draws exactly these nodes. */
export async function expectCanvasNodes(
  page: Page,
  expected: Record<string, string>,
  timeout = 20_000,
): Promise<void> {
  await expect.poll(() => canvasNodes(page), { timeout }).toEqual(expected);
}

/** Folds or unfolds a node with its toggle on the canvas. */
export async function toggle(page: Page, id: string): Promise<void> {
  await page.locator(`[data-toggle-id="${id}"] .toggle-hit`).click();
}

export function presenceChip(page: Page, name: string): Locator {
  return page
    .locator('app-presence-bar')
    .getByRole('listitem', { name: new RegExp(`^${escape(name)}( is editing)?$`, 'u') });
}

// Editing through the spec 5.5 shortcuts. Single-key shortcuts act only while the canvas has
// focus; clicking a node selects it and focuses the canvas.

export function textEditor(page: Page): Locator {
  return page.getByRole('textbox', { name: 'Node text' });
}

export async function select(page: Page, id: string): Promise<void> {
  await node(page, id).click();
  await expect(node(page, id)).toHaveClass(/is-selected/u);
}

/** Tab on a selected node: a new child in edit mode; the text commits once with Enter. */
export async function addChildWithKeys(page: Page, parentId: string, text: string): Promise<void> {
  await select(page, parentId);
  await page.keyboard.press('Tab');
  await expect(textEditor(page)).toBeFocused();
  await textEditor(page).fill(text);
  await page.keyboard.press('Enter');
  await expect(textEditor(page)).toBeHidden();
  await expect(nodeByText(page, text)).toHaveCount(1);
}

/** F2 on a selected node, replace the text, Enter commits. */
export async function editTextWithKeys(page: Page, id: string, text: string): Promise<void> {
  await select(page, id);
  await page.keyboard.press('F2');
  await expect(textEditor(page)).toBeFocused();
  await textEditor(page).fill(text);
  await page.keyboard.press('Enter');
  await expect(textEditor(page)).toBeHidden();
  await expect(node(page, id).locator('text.label')).toHaveText(text);
}

export async function deleteWithKeys(page: Page, id: string): Promise<void> {
  await select(page, id);
  await page.keyboard.press('Delete');
  await expect(node(page, id)).toHaveCount(0);
}

export async function waitUntilSaved(page: Page, timeout = 20_000): Promise<void> {
  await expect(syncStatus(page)).toHaveText('All changes saved', { timeout });
}

/**
 * Waits until every page has no queued change, has confirmed the server's current map version
 * (`data-map-version` on the editor) and draws exactly the server's live nodes. Polls; no sleeps.
 */
export async function expectConverged(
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

/** The short message over the canvas (link mode, refused drops, nothing to undo). */
export function hint(page: Page): Locator {
  return page.locator('.hint .hint-text');
}

export async function expectSelected(page: Page, id: string): Promise<void> {
  await expect(node(page, id)).toHaveClass(/is-selected/u);
  await expect(page.locator('g.node.is-selected')).toHaveCount(1);
}

/** The centre of a drawn node, in page coordinates. */
export async function nodeCentre(page: Page, id: string): Promise<{ x: number; y: number }> {
  const box = await node(page, id).locator('rect.box').boundingBox();
  if (!box) {
    throw new Error(`Node ${id} is not drawn`);
  }
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/**
 * Drags node `fromId` with the mouse and drops it on the middle of node `toId` (the "child"
 * zone). Moves in small steps so the drag threshold and the drop target are seen like a person's
 * drag; `beforeDrop` runs while the pointer is still held over the target.
 */
export async function dragNode(
  page: Page,
  fromId: string,
  toId: string,
  beforeDrop?: () => Promise<void>,
): Promise<void> {
  const from = await nodeCentre(page, fromId);
  const to = await nodeCentre(page, toId);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 8, from.y + 8, { steps: 2 });
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await expect(node(page, fromId)).toHaveClass(/is-dragging/u);
  await beforeDrop?.();
  await page.mouse.up();
}
