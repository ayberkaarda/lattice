import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { fireEvent, render, screen } from '@testing-library/angular';
import { Subject } from 'rxjs';

import type { Role } from '../../../../core/http/api-schema';
import { provideApiTesting, settle } from '../../../../core/testing/http-testing';
import { DialogService, ToastService } from '../../../../shared/ui';
import { WorkspaceStore } from '../../data/workspace.store';
import {
  FakeDialogs,
  FakeToasts,
  expectCall,
  fail,
  workspace,
  superseded,
} from '../../testing/workspace-testing';
import { DeleteWorkspaceDialog } from './delete-workspace-dialog';
import { WorkspacesApi } from '../../../../core/http/workspaces-api';
import { throwError } from 'rxjs';
import { SettingsPage } from './settings-page';

const WS = '/workspaces/research-lab/';

interface Stable {
  whenStable(): Promise<unknown>;
}

async function flush(fixture: Stable): Promise<void> {
  await settle();
  await fixture.whenStable();
  await settle();
}

async function setup(role: Role = 'owner') {
  const dialogs = new FakeDialogs();
  const toasts = new FakeToasts();
  const view = await render(SettingsPage, {
    providers: [
      ...provideApiTesting(),
      provideRouter([]),
      WorkspaceStore,
      { provide: DialogService, useValue: dialogs },
      { provide: ToastService, useValue: toasts },
    ],
  });
  const backend = TestBed.inject(HttpTestingController);
  const store = TestBed.inject(WorkspaceStore);
  const opened = store.load('research-lab');
  expectCall(backend, 'GET', WS).flush(workspace({ role }));
  await opened;
  await flush(view.fixture);
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  return { ...view, backend, dialogs, toasts, store, navigate };
}

function nameInput(): HTMLInputElement {
  return screen.getByLabelText('Workspace name');
}

function rename(value: string): void {
  fireEvent.input(nameInput(), { target: { value } });
  fireEvent.submit(nameInput().closest('form') ?? document.body);
}

describe('SettingsPage', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it.each(['editor', 'viewer'] as const)(
    'tells an %s that only owners change settings',
    async (role) => {
      await setup(role);
      expect(
        screen.getByRole('heading', { name: 'Only owners change workspace settings' }),
      ).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Delete workspace/ })).toBeNull();
    },
  );

  it('shows the current name and the unchanged address', async () => {
    await setup();
    expect(nameInput().value).toBe('Research Lab');
    expect(screen.getByText(/\/workspaces\/research-lab, stays the same/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save name' }).hasAttribute('disabled')).toBe(true);
  });

  it('validates the name before saving', async () => {
    const { fixture, backend } = await setup();
    rename('   ');
    await flush(fixture);
    expect(screen.getByText('Enter a name for the workspace.')).toBeTruthy();
    expect(document.activeElement).toBe(nameInput());
    backend.expectNone(() => true);
  });

  it('renames the workspace', async () => {
    const { fixture, backend, toasts, store } = await setup();
    rename(' Atlas ');
    await flush(fixture);
    const request = expectCall(backend, 'PATCH', WS);
    expect(request.request.body).toEqual({ name: 'Atlas' });
    request.flush(workspace({ name: 'Atlas' }));
    await flush(fixture);
    expect(store.workspace()?.name).toBe('Atlas');
    expect(toasts.messages()).toEqual(['The workspace is now called “Atlas”.']);
  });

  it('does not send an unchanged name', async () => {
    const { fixture, backend } = await setup();
    rename('Research Lab');
    await flush(fixture);
    backend.expectNone(() => true);
  });

  it('shows a rejected name on the field', async () => {
    const { fixture, backend } = await setup();
    rename('Atlas');
    await flush(fixture);
    fail(expectCall(backend, 'PATCH', WS), 'INVALID_PAYLOAD', 422, {
      errors: { name: ['The name contains unsupported characters.'] },
    });
    await flush(fixture);
    expect(screen.getByText(/contains characters that cannot be used/)).toBeTruthy();
    expect(document.activeElement).toBe(nameInput());
  });

  it('reloads the workspace when renaming is forbidden', async () => {
    const { fixture, backend, store } = await setup();
    rename('Atlas');
    await flush(fixture);
    fail(expectCall(backend, 'PATCH', WS), 'FORBIDDEN', 403);
    await flush(fixture);
    expect(screen.getByRole('alert').textContent).toContain('You do not have permission');
    expectCall(backend, 'GET', WS).flush(workspace({ role: 'editor' }));
    await flush(fixture);
    expect(store.isOwner()).toBe(false);
    expect(
      screen.getByRole('heading', { name: 'Only owners change workspace settings' }),
    ).toBeTruthy();
  });

  it('shows other rename failures in a focused banner', async () => {
    const { fixture, backend } = await setup();
    rename('Atlas');
    await flush(fixture);
    fail(expectCall(backend, 'PATCH', WS), 'INTERNAL_ERROR', 500);
    await flush(fixture);
    expect(document.activeElement).toBe(screen.getByRole('alert'));
  });

  it('deletes after the typed confirmation and returns to the list', async () => {
    const { fixture, backend, dialogs, toasts, navigate } = await setup();
    fireEvent.click(screen.getByRole('button', { name: 'Delete workspace…' }));
    await flush(fixture);
    expect(dialogs.opened[0]).toEqual({
      component: DeleteWorkspaceDialog,
      data: { name: 'Research Lab' },
    });
    expectCall(backend, 'DELETE', WS).flush(null, { status: 204, statusText: 'No Content' });
    await flush(fixture);
    expect(toasts.messages()).toEqual(['“Research Lab” was deleted.']);
    expect(navigate).toHaveBeenCalledWith(['/workspaces']);
  });

  it('keeps the workspace when the dialog is dismissed', async () => {
    const { fixture, backend, dialogs } = await setup();
    dialogs.openResult = undefined;
    fireEvent.click(screen.getByRole('button', { name: 'Delete workspace…' }));
    await flush(fixture);
    backend.expectNone(() => true);
  });

  it('shows a refused delete and reloads the workspace', async () => {
    const { fixture, backend } = await setup();
    fireEvent.click(screen.getByRole('button', { name: 'Delete workspace…' }));
    await flush(fixture);
    fail(expectCall(backend, 'DELETE', WS), 'NOT_FOUND', 404);
    await flush(fixture);
    expect(screen.getByRole('alert').textContent).toContain('We could not find');
    expectCall(backend, 'GET', WS).flush(workspace());
    await flush(fixture);
  });

  it('shows other delete failures without reloading', async () => {
    const { fixture, backend } = await setup();
    fireEvent.click(screen.getByRole('button', { name: 'Delete workspace…' }));
    await flush(fixture);
    fail(expectCall(backend, 'DELETE', WS), 'INTERNAL_ERROR', 500);
    await flush(fixture);
    expect(document.activeElement).toBe(screen.getByRole('alert'));
  });

  it('deletes the workspace named in the confirmation even if another one opened meanwhile', async () => {
    const { fixture, backend, dialogs, store, toasts, navigate } = await setup();
    const close = new Subject<unknown>();
    dialogs.closeWith = close;
    fireEvent.click(screen.getByRole('button', { name: 'Delete workspace…' }));
    await flush(fixture);
    expect(dialogs.opened[0]?.data).toEqual({ name: 'Research Lab' });
    const switched = store.load('beta');
    expectCall(backend, 'GET', '/workspaces/beta/').flush(
      workspace({ id: 'w-beta', slug: 'beta', name: 'Beta' }),
    );
    await switched;
    await flush(fixture);
    close.next(true);
    close.complete();
    await flush(fixture);
    expectCall(backend, 'DELETE', WS).flush(null, { status: 204, statusText: 'No Content' });
    await flush(fixture);
    expect(toasts.messages()).toEqual(['“Research Lab” was deleted.']);
    expect(navigate).not.toHaveBeenCalled();
    expect(store.workspace()?.name).toBe('Beta');
  });

  it('reports nothing when the session changed while renaming or deleting', async () => {
    const { fixture, backend, toasts, navigate } = await setup();
    const api = TestBed.inject(WorkspacesApi);
    vi.spyOn(api, 'rename').mockReturnValueOnce(throwError(superseded));
    rename('Atlas');
    await flush(fixture);
    expect(screen.queryByRole('alert')).toBeNull();
    expectCall(backend, 'GET', WS).flush(workspace());
    await flush(fixture);

    vi.spyOn(api, 'delete').mockReturnValueOnce(throwError(superseded));
    fireEvent.click(screen.getByRole('button', { name: 'Delete workspace…' }));
    await flush(fixture);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(toasts.shown).toEqual([]);
    expect(navigate).not.toHaveBeenCalled();
    expectCall(backend, 'GET', WS).flush(workspace());
    await flush(fixture);
  });
});
