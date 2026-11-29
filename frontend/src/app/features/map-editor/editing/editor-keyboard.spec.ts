import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { fireEvent, screen } from '@testing-library/angular';

import { settle } from '../../../core/testing/http-testing';
import { ExportDialog } from '../../export/export-dialog';
import { stubPopover } from '../../workspaces/testing/workspace-testing';
import type { MapCanvas } from '../canvas/map-canvas';
import type { MapSnapshot } from '../model/map-model';
import { PaletteDialog } from '../palette/palette-dialog';
import { MapStore } from '../store/map.store';
import { A, B, C, D, MAP_ID, node, ROOT, snapshot } from '../store/testing/store-fixtures';
import {
  API,
  nodeBox,
  present,
  sent,
  setupEditorPage,
  type EditorPageOptions,
} from '../testing/editor-page-harness';
import { ShortcutHelp } from './shortcut-help';

let restorePopover: () => void;
beforeAll(() => {
  restorePopover = stubPopover();
});
afterAll(() => {
  restorePopover();
});

async function setup(options: EditorPageOptions = {}) {
  const view = await setupEditorPage(options);
  const store = view.fixture.debugElement.injector.get(MapStore);
  const canvasHost = present(view.container.querySelector<HTMLElement>('app-map-canvas'));
  canvasHost.focus();
  async function press(
    key: string,
    modifiers: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean } = {},
    target: Element = canvasHost,
  ): Promise<boolean> {
    const notPrevented = fireEvent.keyDown(target, { key, ...modifiers });
    await settle();
    await view.fixture.whenStable();
    return notPrevented;
  }
  async function select(id: string): Promise<void> {
    fireEvent.click(nodeBox(view.container, id));
    await view.fixture.whenStable();
  }
  const submissions = () => sent(view.server).filter((message) => message.type === 'op.submit');
  const hint = () => view.container.querySelector('.hint-text')?.textContent.trim() ?? null;
  return { ...view, store, canvasHost, press, select, submissions, hint };
}

/** Root with A (children C and D2..D6) and B: deleting A removes 7 nodes. */
function bigSnapshot(): MapSnapshot {
  const base = snapshot(5);
  const extra = ['e1', 'e2', 'e3', 'e4', 'e5'].map((suffix, index) =>
    node(`01900000-0000-7000-8000-0000000000${suffix}`, A, `X${'abcde'.charAt(index)}`, {
      text: suffix,
    }),
  );
  return { ...base, nodes: [...base.nodes, node(D, A, 'W', { text: 'D' }), ...extra] };
}

describe('editor shortcuts (spec 5.5)', () => {
  it('Tab adds a child, opens the editor, and Enter saves its text once', async () => {
    const { press, select, submissions, store, container, canvasHost, fixture } = await setup();
    await select(A);

    expect(await press('Tab')).toBe(false);
    const create = submissions().at(-1);
    expect(create).toMatchObject({ kind: 'node.create', payload: { parent_id: A, after_id: C } });
    const field = screen.getByRole('textbox', { name: 'Node text' });
    expect(document.activeElement).toBe(field);
    const newId = present(store.editingNodeId());

    fireEvent.input(field, { target: { value: 'Fresh idea' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await settle();
    await fixture.whenStable();
    expect(store.editingNodeId()).toBeNull();
    expect(store.nodes().get(newId)?.text).toBe('Fresh idea');
    expect(container.querySelector('textarea')).toBeNull();
    expect(document.activeElement).toBe(canvasHost);
  });

  it('lets Tab and Shift+Tab leave the canvas when nothing is selected (no keyboard trap)', async () => {
    const { press, submissions, select } = await setup();
    expect(await press('Tab')).toBe(true);
    expect(await press('Tab', { shiftKey: true })).toBe(true);
    await select(B);
    expect(await press('Tab', { shiftKey: true })).toBe(true);
    expect(submissions()).toHaveLength(0);
  });

  it('Enter adds a sibling after the selection, or a child of the root', async () => {
    const first = await setup();
    await first.select(B);
    expect(await first.press('Enter')).toBe(false);
    expect(first.submissions().at(-1)).toMatchObject({
      kind: 'node.create',
      payload: { parent_id: ROOT, after_id: B },
    });
    TestBed.resetTestingModule();

    const second = await setup();
    await second.select(ROOT);
    await second.press('Enter');
    expect(second.submissions().at(-1)).toMatchObject({
      kind: 'node.create',
      payload: { parent_id: ROOT, after_id: B },
    });
  });

  it('F2 and double-click edit; Escape cancels without an operation', async () => {
    const { press, select, submissions, store, container, fixture } = await setup();
    await select(B);
    await press('F2');
    const field = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Node text' });
    expect(field.value).toBe('B');
    fireEvent.input(field, { target: { value: 'Changed' } });
    fireEvent.keyDown(field, { key: 'Escape' });
    await fixture.whenStable();
    expect(store.editingNodeId()).toBeNull();
    expect(submissions()).toHaveLength(0);

    fireEvent.dblClick(nodeBox(container, C));
    await fixture.whenStable();
    expect(store.editingNodeId()).toBe(C);
    expect(container.querySelector(`[data-node-id="${C}"]`)?.classList).toContain('is-editing');
  });

  it('Escape clears the selection', async () => {
    const { press, select, store } = await setup();
    await select(B);
    await press('Escape');
    expect(store.selectedIds()).toEqual([]);
  });

  it('arrows move between parent, children and siblings', async () => {
    const { press, store } = await setup();
    await press('ArrowDown');
    expect(store.selectedIds()).toEqual([ROOT]);
    await press('ArrowRight');
    expect(store.selectedIds()).toEqual([A]);
    await press('ArrowDown');
    expect(store.selectedIds()).toEqual([B]);
    await press('ArrowUp');
    expect(store.selectedIds()).toEqual([A]);
    await press('ArrowRight');
    expect(store.selectedIds()).toEqual([C]);
    await press('ArrowLeft');
    expect(store.selectedIds()).toEqual([A]);
    await press('ArrowLeft');
    await press('ArrowLeft');
    expect(store.selectedIds()).toEqual([ROOT]);
  });

  it('Space folds the selected branch for this user only', async () => {
    const { press, select, backend, submissions } = await setup();
    await select(A);
    expect(await press(' ')).toBe(false);
    const put = backend.expectOne(`${API}/maps/${MAP_ID}/view-state/nodes/${A}/`);
    expect(put.request.method).toBe('PUT');
    put.flush({ node_id: A, collapsed: true });
    await select(B);
    await press(' ');
    backend.expectNone(`${API}/maps/${MAP_ID}/view-state/nodes/${B}/`);
    expect(submissions()).toHaveLength(0);
  });

  it('Delete removes a small branch at once and keeps the root', async () => {
    const { press, select, submissions, dialogs, hint } = await setup();
    await select(ROOT);
    await press('Delete');
    expect(submissions()).toHaveLength(0);
    expect(hint()).toBe('The central node cannot be deleted.');

    await select(A);
    await press('Backspace');
    expect(dialogs.confirms).toHaveLength(0);
    expect(submissions().at(-1)).toMatchObject({ kind: 'node.delete', payload: { node_id: A } });
  });

  it('Delete asks first for more than five nodes', async () => {
    const { press, select, submissions, dialogs } = await setup({ snapshot: bigSnapshot() });
    dialogs.answers.push(false);
    await select(A);
    await press('Delete');
    expect(dialogs.confirms[0]).toMatchObject({ title: 'Delete 8 nodes?', confirmLabel: 'Delete' });
    expect(submissions()).toHaveLength(0);

    dialogs.answers.push(true);
    await press('Delete');
    expect(submissions().at(-1)).toMatchObject({
      kind: 'node.delete',
      payload: { node_id: A },
    });
  });

  it('Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z undo and redo, but not inside a text field', async () => {
    const { press, hint, select, fixture } = await setup();
    await press('z', { ctrlKey: true }, document.body);
    expect(hint()).toBe('Nothing to undo.');
    await press('Z', { metaKey: true, shiftKey: true }, document.body);
    expect(hint()).toBe('Nothing to redo.');

    await select(B);
    await press('F2');
    const field = screen.getByRole('textbox', { name: 'Node text' });
    const native = fireEvent.keyDown(field, { key: 'z', ctrlKey: true });
    await fixture.whenStable();
    expect(native).toBe(true);
  });

  it('Ctrl/Cmd+K opens the palette, Ctrl/Cmd+E the export dialog and ? the shortcut help', async () => {
    const { press, dialogs, page } = await setup();
    await press('k', { ctrlKey: true });
    expect(dialogs.opened.at(-1)?.component).toBe(PaletteDialog);
    await press('e', { metaKey: true }, document.body);
    expect(dialogs.opened.at(-1)?.component).toBe(ExportDialog);
    await press('?', { shiftKey: true });
    expect(dialogs.opened.at(-1)?.component).toBe(ShortcutHelp);
    const source = await (page as unknown as { pngSource: () => Promise<unknown> }).pngSource();
    expect((source as { svg: unknown }).svg).toBeInstanceOf(SVGSVGElement);
  });

  it('L starts link mode: a click on the target links the nodes, Escape cancels', async () => {
    const { press, select, submissions, hint, container, fixture } = await setup();
    await select(B);
    await press('l');
    expect(hint()).toBe('Link mode: click the node to link to. Esc cancels.');
    expect(container.querySelector('app-map-canvas')?.hasAttribute('data-link-mode')).toBe(true);

    fireEvent.click(nodeBox(container, B));
    await fixture.whenStable();
    expect(hint()).toBe('Pick a different node to link to.');

    fireEvent.click(nodeBox(container, A));
    await fixture.whenStable();
    expect(submissions().at(-1)).toMatchObject({
      kind: 'link.create',
      payload: { source_id: B, target_id: A },
    });

    await select(A);
    await press('L');
    await press('Escape');
    expect(container.querySelector('app-map-canvas')?.hasAttribute('data-link-mode')).toBe(false);
    expect(submissions().filter((message) => message.kind === 'link.create')).toHaveLength(1);
  });

  it('ignores single-key shortcuts when focus is elsewhere (WCAG 2.1.4)', async () => {
    const { press, select, submissions } = await setup();
    await select(B);
    expect(await press('Delete', {}, document.body)).toBe(true);
    expect(await press('Tab', {}, document.body)).toBe(true);
    expect(submissions()).toHaveLength(0);
  });

  it('refuses changes for viewers with a hint', async () => {
    const { press, select, submissions, hint } = await setup({ role: 'viewer' });
    await select(B);
    await press('Tab');
    expect(hint()).toBe('This map is view only.');
    await press('F2');
    await press('l');
    expect(screen.queryByRole('textbox', { name: 'Node text' })).toBeNull();
    expect(submissions()).toHaveLength(0);
  });
});

describe('drag and drop', () => {
  async function drag(
    view: Awaited<ReturnType<typeof setup>>,
    nodeId: string,
    targetId: string,
    finish = true,
  ): Promise<void> {
    const scene = present(view.page.scene());
    const from = present(scene.rects.get(nodeId));
    const to = present(scene.rects.get(targetId));
    const canvas: MapCanvas = present(view.page.canvas());
    const toClient = (x: number, y: number) => {
      const { x: vx, y: vy, k } = canvas.viewport();
      return { clientX: x * k + vx, clientY: y * k + vy };
    };
    const start = toClient(from.x + 4, from.y + from.h / 2);
    fireEvent.pointerDown(nodeBox(view.container, nodeId), { ...start, pointerId: 1, button: 0 });
    fireEvent.pointerMove(window, { ...toClient(from.x + 30, from.y + 30), pointerId: 1 });
    fireEvent.pointerMove(window, { ...toClient(to.x + to.w / 2, to.y + to.h / 2), pointerId: 1 });
    await view.fixture.whenStable();
    if (finish) {
      fireEvent.pointerUp(window, { pointerId: 1 });
      fireEvent.click(nodeBox(view.container, targetId));
      await settle();
      await view.fixture.whenStable();
    }
  }

  it('moves a node with one node.move and an after_id anchor', async () => {
    const view = await setup();
    await drag(view, B, C);
    expect(view.submissions()).toHaveLength(1);
    expect(view.submissions()[0]).toMatchObject({
      kind: 'node.move',
      payload: { node_id: B, parent_id: C, after_id: null },
    });
    // The click that ended the drag did not change the selection to the target.
    expect(view.store.selectedIds()).toEqual([B]);
  });

  it('rejects a drop into the node own branch with a visible hint', async () => {
    const view = await setup();
    await drag(view, A, C, false);
    expect(view.container.querySelector('.drop.is-invalid')).not.toBeNull();
    expect(view.container.querySelector(`[data-node-id="${A}"]`)?.classList).toContain(
      'is-dragging',
    );
    expect(view.container.querySelector('.ghost')?.textContent).toContain('A');
    fireEvent.pointerUp(window, { pointerId: 1 });
    await view.fixture.whenStable();
    expect(view.hint()).toBe('A node cannot move into its own branch.');
    expect(view.submissions()).toHaveLength(0);
  });

  it('keeps the root in place and lets a press without movement stay a click', async () => {
    const view = await setup();
    await drag(view, ROOT, B);
    expect(view.hint()).toBe('The central node stays where it is.');
    expect(view.submissions()).toHaveLength(0);

    fireEvent.pointerDown(nodeBox(view.container, C), { clientX: 1, clientY: 1, pointerId: 2 });
    fireEvent.pointerUp(window, { pointerId: 2 });
    fireEvent.click(nodeBox(view.container, C));
    await view.fixture.whenStable();
    expect(view.store.selectedIds()).toEqual([C]);

    fireEvent.pointerDown(nodeBox(view.container, C), { clientX: 1, clientY: 1, pointerId: 3 });
    fireEvent.pointerMove(window, { clientX: 300, clientY: 300, pointerId: 3 });
    fireEvent(window, new Event('pointercancel'));
    await view.fixture.whenStable();
    expect(view.container.querySelector('.ghost')).toBeNull();
  });
});

describe('side features on the page', () => {
  it('mounts the outline tree with every visible node', async () => {
    await setup();
    const tree = screen.getByRole('tree', { name: 'Map outline' });
    expect(tree).toBeTruthy();
    expect(screen.getAllByRole('treeitem').length).toBeGreaterThanOrEqual(3);
  });

  it('opens and closes the history panel and highlights what an entry touched', async () => {
    const { fixture, page, container } = await setup();
    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    await fixture.whenStable();
    expect(container.querySelector('app-map-history')).not.toBeNull();
    TestBed.inject(HttpTestingController)
      .match((request) => request.url === `${API}/maps/${MAP_ID}/operations/`)
      .forEach((request) => {
        request.flush({ next: null, results: [] });
      });

    (page as unknown as { onHistoryHighlight(h: unknown): void }).onHistoryHighlight({
      seq: 4,
      nodeIds: new Set([B]),
    });
    await fixture.whenStable();
    expect(container.querySelector(`[data-node-id="${B}"] .halo`)).not.toBeNull();

    page.toggleHistory();
    await fixture.whenStable();
    expect(container.querySelector('app-map-history')).toBeNull();
    expect(page.highlight().size).toBe(0);
  });

  it('exposes the version and pending count for tests and tools', async () => {
    const { container } = await setup();
    const root = present(container.querySelector('.editor'));
    expect(root.getAttribute('data-map-version')).toBe('5');
    expect(root.getAttribute('data-pending')).toBe('0');
  });
});
