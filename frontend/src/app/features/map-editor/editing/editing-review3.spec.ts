import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { fireEvent, screen } from '@testing-library/angular';

import { AuthStore } from '../../../core/auth/auth.store';
import { signIn } from '../../../core/testing/auth-fixtures';
import { settle } from '../../../core/testing/http-testing';
import { stubPopover } from '../../workspaces/testing/workspace-testing';
import { MapStore } from '../store/map.store';
import { B, MAP_ID } from '../store/testing/store-fixtures';
import { nodeBox, present, sent, setupEditorPage } from '../testing/editor-page-harness';
import { DraftKeeper } from './draft-store';

let restorePopover: () => void;
beforeAll(() => {
  restorePopover = stubPopover();
});
afterAll(() => {
  restorePopover();
});

async function setup() {
  const view = await setupEditorPage();
  const store = view.fixture.debugElement.injector.get(MapStore);
  const canvasHost = present(view.container.querySelector<HTMLElement>('app-map-canvas'));
  canvasHost.focus();
  const flush = async (): Promise<void> => {
    await settle();
    await view.fixture.whenStable();
  };
  const field = () => screen.queryByRole<HTMLTextAreaElement>('textbox', { name: 'Node text' });
  const textSubmissions = () =>
    sent(view.server).filter(
      (message) => message.type === 'op.submit' && message.kind === 'node.update_text',
    );
  async function editB(text: string): Promise<void> {
    fireEvent.click(nodeBox(view.container, B));
    await view.fixture.whenStable();
    fireEvent.keyDown(canvasHost, { key: 'F2' });
    await flush();
    fireEvent.input(present(field()), { target: { value: text } });
  }
  /** Another account signs in (in this tab, or adopted from another tab). */
  async function switchAccount(): Promise<void> {
    await signIn(TestBed.inject(AuthStore), TestBed.inject(HttpTestingController));
    await flush();
  }
  return { ...view, store, canvasHost, flush, field, textSubmissions, editB, switchAccount };
}

describe('review round 3: drafts belong to the account that wrote them', () => {
  it('ends the active edit on an account change and never keeps or sends it as the new account', async () => {
    const view = await setup();
    const keeper = TestBed.inject(DraftKeeper);
    await view.editB('Written by the first account');

    await view.switchAccount();
    expect(view.field()).toBeNull();
    expect(view.store.editingNodeId()).toBeNull();

    void TestBed.inject(Router)
      .navigateByUrl('/elsewhere')
      .catch(() => false);
    await view.flush();
    view.fixture.destroy();
    expect(keeper.size).toBe(0);
    expect(view.textSubmissions()).toEqual([]);
    expect(view.toasts.shown.map((toast) => toast.actionLabel)).not.toContain('Copy text');
  });

  it('dismisses recovery toasts and disarms their actions on an account change', async () => {
    const view = await setup();
    const dismiss = vi.spyOn(view.toasts, 'dismiss');
    await view.editB('Mine');
    fireEvent.keyDown(present(view.field()), { key: 'Enter' });
    await view.flush();
    const update = present(view.textSubmissions().at(-1)) as unknown as {
      client_id: string;
      client_seq: number;
    };
    view.server.last.receive({
      type: 'op.reject',
      client_id: update.client_id,
      client_seq: update.client_seq,
      reason: 'VERSION_CONFLICT',
      detail: 'stale',
    });
    await view.flush();
    const index = view.toasts.shown.findIndex((toast) => toast.actionLabel === 'Edit again');
    expect(index).toBeGreaterThanOrEqual(0);

    await view.switchAccount();
    expect(dismiss).toHaveBeenCalledWith(index + 1);
    view.toasts.shown[index]?.action?.();
    await view.flush();
    expect(view.field()).toBeNull();
    expect(MAP_ID).toBeDefined();
  });
});
