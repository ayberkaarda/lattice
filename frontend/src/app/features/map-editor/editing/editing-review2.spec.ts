import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { fireEvent, screen } from '@testing-library/angular';

import { settle } from '../../../core/testing/http-testing';
import { stubPopover } from '../../workspaces/testing/workspace-testing';
import type { MapSnapshot } from '../model/map-model';
import { MapStore } from '../store/map.store';
import { A, B, node, ROOT, snapshot } from '../store/testing/store-fixtures';
import {
  type EditorPageOptions,
  nodeBox,
  present,
  sent,
  setupEditorPage,
} from '../testing/editor-page-harness';
import { DraftKeeper } from './draft-store';

let restorePopover: () => void;
beforeAll(() => {
  restorePopover = stubPopover();
});
afterAll(() => {
  restorePopover();
});

const OTHER_ACTOR = '01900000-0000-7000-8000-0000000000c9';

async function setup(options: EditorPageOptions = {}) {
  const view = await setupEditorPage(options);
  const store = view.fixture.debugElement.injector.get(MapStore);
  const canvasHost = present(view.container.querySelector<HTMLElement>('app-map-canvas'));
  canvasHost.focus();
  async function press(key: string, target: Element = canvasHost): Promise<void> {
    fireEvent.keyDown(target, { key });
    await settle();
    await view.fixture.whenStable();
  }
  async function select(id: string): Promise<void> {
    fireEvent.click(nodeBox(view.container, id));
    await view.fixture.whenStable();
  }
  async function remote(seq: number, operation: object): Promise<void> {
    view.server.last.receive({
      type: 'op.broadcast',
      seq,
      actor_id: OTHER_ACTOR,
      client_id: null,
      client_seq: null,
      undo_of_seq: null,
      redo_of_seq: null,
      created_at: '2026-11-29T10:00:00.000000Z',
      ...operation,
    });
    await settle();
    await view.fixture.whenStable();
  }
  const submissions = () =>
    sent(view.server).filter((message) => message.type === 'op.submit') as unknown as {
      kind: string;
      client_seq: number;
      payload: Record<string, unknown>;
    }[];
  const hint = () => view.container.querySelector('.hint-text')?.textContent.trim() ?? '';
  const field = () => screen.queryByRole<HTMLTextAreaElement>('textbox', { name: 'Node text' });
  return { ...view, store, canvasHost, press, select, remote, submissions, hint, field };
}

function bigSnapshot(): MapSnapshot {
  const base = snapshot(5);
  const extra = ['e1', 'e2', 'e3', 'e4', 'e5'].map((suffix, index) =>
    node(`01900000-0000-7000-8000-0000000000${suffix}`, A, `X${'abcde'.charAt(index)}`, {
      text: suffix,
    }),
  );
  return { ...base, nodes: [...base.nodes, ...extra] };
}

describe('review round 2', () => {
  it('P5-W3-01 does not overwrite text that changed while editing, and keeps the draft', async () => {
    const view = await setup();
    await view.select(B);
    await view.press('F2');
    fireEvent.input(present(view.field()), { target: { value: 'Mine' } });

    await view.remote(6, {
      kind: 'node.update_text',
      payload: { node_id: B, text: 'Theirs', prev_version: 1 },
      result: { version: 2 },
    });
    fireEvent.keyDown(present(view.field()), { key: 'Enter' });
    await settle();
    await view.fixture.whenStable();

    expect(view.submissions().filter((message) => message.kind === 'node.update_text')).toEqual([]);
    expect(view.field()?.value).toBe('Mine');
    expect(view.hint()).toContain('Theirs');

    // Saving again, knowingly, replaces their text from the version the user has now seen.
    fireEvent.keyDown(present(view.field()), { key: 'Enter' });
    await settle();
    expect(view.submissions().at(-1)).toMatchObject({
      kind: 'node.update_text',
      payload: { node_id: B, text: 'Mine', prev_version: 2 },
    });
  });

  it('P5-W3-01 keeps the draft of a rejected text change for another try', async () => {
    const view = await setup();
    await view.select(B);
    await view.press('F2');
    fireEvent.input(present(view.field()), { target: { value: 'Mine' } });
    fireEvent.keyDown(present(view.field()), { key: 'Enter' });
    await settle();
    const update = present(view.submissions().at(-1));
    expect(update.kind).toBe('node.update_text');

    view.server.last.receive({
      type: 'op.reject',
      client_id: (update as unknown as { client_id: string }).client_id,
      client_seq: update.client_seq,
      reason: 'VERSION_CONFLICT',
      detail: 'stale',
    });
    await settle();
    await view.fixture.whenStable();
    const toast = view.toasts.shown.find((shown) => shown.actionLabel === 'Edit again');
    expect(toast?.message).toContain('kept');
    toast?.action?.();
    await settle();
    await view.fixture.whenStable();
    expect(view.field()?.value).toBe('Mine');
  });

  it('P5-W3-02 deletes nothing when the branch changed while the confirmation was open', async () => {
    const view = await setup({ snapshot: bigSnapshot() });
    await view.select(A);
    view.dialogs.confirm = async () => {
      await view.remote(6, {
        kind: 'node.create',
        payload: {
          node_id: '01900000-0000-7000-8000-0000000000f9',
          parent_id: A,
          after_id: null,
          text: 'Late',
          style: {},
        },
        result: {
          node: {
            id: '01900000-0000-7000-8000-0000000000f9',
            parent_id: A,
            position: 'A',
            text: 'Late',
            style: {},
            version: 1,
          },
          rebalanced: [],
        },
      });
      return true;
    };
    await view.press('Delete');
    await settle();
    await view.fixture.whenStable();
    expect(view.submissions().filter((message) => message.kind === 'node.delete')).toEqual([]);
    expect(view.hint()).toContain('changed');
    expect(view.store.nodes().has(A)).toBe(true);
  });

  it('P5-W3-03 refuses deferred completions after a terminal stop and keeps the text', async () => {
    const view = await setup({ snapshot: bigSnapshot() });
    await view.select(A);
    view.dialogs.confirm = async () => {
      view.server.last.serverClose(4403);
      await settle();
      await view.fixture.whenStable();
      return true;
    };
    await view.press('Delete');
    expect(view.store.pendingCount()).toBe(0);
    expect(view.store.nodes().has(A)).toBe(true);
    TestBed.resetTestingModule();

    const second = await setup();
    await second.select(B);
    await second.press('F2');
    fireEvent.input(present(second.field()), { target: { value: 'Unsaved words' } });
    second.server.last.serverClose(4410);
    await settle();
    await second.fixture.whenStable();
    fireEvent.keyDown(present(second.field()), { key: 'Enter' });
    await settle();
    await second.fixture.whenStable();
    expect(second.store.pendingCount()).toBe(0);
    expect(second.store.nodes().get(B)?.text).toBe('B');
    const toast = second.toasts.shown.find((shown) => shown.actionLabel === 'Copy text');
    expect(toast?.message).toContain('not saved');
  });

  it('P5-W3-03 refuses a link completed after a terminal stop', async () => {
    const view = await setup();
    await view.select(B);
    await view.press('l');
    view.server.last.serverClose(4403);
    await settle();
    await view.fixture.whenStable();
    fireEvent.click(nodeBox(view.container, A));
    await view.fixture.whenStable();
    expect(view.store.pendingCount()).toBe(0);
    expect(view.store.links().size).toBe(1);
  });

  it('P5-W3-04 keeps an unsaved draft in memory when the page goes away and offers it back', async () => {
    const view = await setup();
    // The app-wide keeper outlives the editor page (a route change inside the app).
    const keeper = TestBed.inject(DraftKeeper);
    const providers = [{ provide: DraftKeeper, useValue: keeper }];
    await view.select(B);
    await view.press('F2');
    fireEvent.input(present(view.field()), { target: { value: 'Half a thought' } });
    // Leaving through the router: the draft is sent while the socket is still open, and kept.
    void TestBed.inject(Router)
      .navigateByUrl('/elsewhere')
      .catch(() => false);
    await settle();
    expect(view.submissions().at(-1)).toMatchObject({
      kind: 'node.update_text',
      payload: { node_id: B, text: 'Half a thought' },
    });
    expect(keeper.size).toBe(1);
    expect(sessionStorage.length).toBe(0);
    view.fixture.destroy();
    TestBed.resetTestingModule();

    const again = await setup({ providers });
    const toast = again.toasts.shown.find((shown) => shown.actionLabel === 'Restore');
    expect(toast?.message).toContain('B');
    toast?.action?.();
    await settle();
    await again.fixture.whenStable();
    expect(again.field()?.value).toBe('Half a thought');
    expect(keeper.size).toBe(0);
  });

  it('P5-W3-06 completes a link with the keyboard', async () => {
    const view = await setup();
    await view.select(B);
    await view.press('l');
    await view.press('ArrowUp');
    expect(view.hint()).toContain('A');
    expect(view.container.querySelector('.drop')).not.toBeNull();
    await view.press('Enter');
    expect(view.submissions().at(-1)).toMatchObject({
      kind: 'link.create',
      payload: { source_id: B, target_id: A },
    });
    expect(view.submissions().filter((message) => message.kind === 'node.create')).toEqual([]);

    await view.select(A);
    await view.press('l');
    await view.press('Enter');
    expect(view.hint()).toContain('arrow');
    await view.press('ArrowLeft');
    expect(view.hint()).toContain('Root');
    await view.press('Escape');
    expect(view.container.querySelector('app-map-canvas')?.hasAttribute('data-link-mode')).toBe(
      false,
    );
    expect(ROOT).toBeDefined();
  });
});
