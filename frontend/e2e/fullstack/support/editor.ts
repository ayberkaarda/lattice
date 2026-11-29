import { type Locator, type Page, expect } from '@playwright/test';

import type { Snapshot } from './api';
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
