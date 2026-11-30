import { signIn } from '../../../../core/testing/auth-fixtures';
import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { fireEvent, render, screen } from '@testing-library/angular';

import { AuthStore } from '../../../../core/auth/auth.store';
import type { Member, Role } from '../../../../core/http/api-schema';
import { provideApiTesting, settle } from '../../../../core/testing/http-testing';
import { DialogService, ToastService } from '../../../../shared/ui';
import { MembersStore } from '../../data/members.store';
import { WorkspaceStore } from '../../data/workspace.store';
import {
  FakeDialogs,
  FakeToasts,
  expectCall,
  fail,
  member,
  page,
  stubPopover,
  team,
  workspace,
  superseded,
} from '../../testing/workspace-testing';
import { MembersApi } from '../../../../core/http/members-api';
import { Subject, throwError } from 'rxjs';
import { MembersPage } from './members-page';
import {
  TransferOwnershipDialog,
  type TransferOwnershipDialogData,
} from './transfer-ownership-dialog';

const WS = '/workspaces/research-lab/';
const LIST = '/workspaces/research-lab/members/';

let restorePopover: () => void;
beforeAll(() => {
  restorePopover = stubPopover();
});
afterAll(() => {
  restorePopover();
});

async function setup(
  role: Role = 'owner',
  members: Member[] = team(role),
  next: string | null = null,
) {
  const dialogs = new FakeDialogs();
  const toasts = new FakeToasts();
  const view = await render(MembersPage, {
    providers: [
      ...provideApiTesting(),
      provideRouter([]),
      WorkspaceStore,
      { provide: DialogService, useValue: dialogs },
      { provide: ToastService, useValue: toasts },
    ],
  });
  const backend = TestBed.inject(HttpTestingController);
  await signIn(TestBed.inject(AuthStore), backend);
  const store = TestBed.inject(WorkspaceStore);
  const opened = store.load('research-lab');
  expectCall(backend, 'GET', WS).flush(workspace({ role }));
  await opened;
  await view.fixture.whenStable();
  expectCall(backend, 'GET', LIST).flush(page(members, next));
  await flush(view.fixture);
  return { ...view, backend, dialogs, toasts, store };
}

async function flush(fixture: { whenStable(): Promise<unknown> }): Promise<void> {
  await settle();
  await fixture.whenStable();
  await settle();
}

function actionsFor(name: string): HTMLElement {
  return screen.getByRole('button', { name: `Actions for ${name}` });
}

async function choose(
  fixture: { whenStable(): Promise<unknown> },
  name: string,
  item: string,
): Promise<void> {
  fireEvent.click(actionsFor(name));
  await fixture.whenStable();
  fireEvent.click(screen.getByRole('menuitem', { name: item }));
  await flush(fixture);
}

describe('MembersPage', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('lists members with their roles and marks the caller', async () => {
    await setup();
    expect(screen.getByRole('heading', { name: 'Members' })).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(4);
    expect(screen.getByText('(you)')).toBeTruthy();
    expect(screen.getByText('grace@example.com')).toBeTruthy();
    expect(screen.getAllByText('Owner')).toHaveLength(2);
  });

  it('gives owners row menus and an invite link', async () => {
    await setup('owner');
    expect(screen.getByRole('link', { name: 'Invite people' }).getAttribute('href')).toBe(
      '/workspaces/research-lab/invitations',
    );
    expect(screen.getAllByRole('button', { name: /^Actions for / })).toHaveLength(4);
  });

  it.each(['editor', 'viewer'] as const)('lets an %s only leave', async (role) => {
    await setup(role);
    expect(screen.queryByRole('link', { name: 'Invite people' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Actions for / })).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Leave' })).toHaveLength(1);
  });

  it('disables the current role in the menu', async () => {
    const { fixture } = await setup();
    fireEvent.click(actionsFor('Alan Turing'));
    await fixture.whenStable();
    expect(
      screen.getByRole('menuitem', { name: 'Make editor' }).getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      screen.getByRole('menuitem', { name: 'Make viewer' }).getAttribute('aria-disabled'),
    ).toBe('false');
  });

  it('changes a role at once and confirms it', async () => {
    const { fixture, backend, dialogs, toasts } = await setup();
    await choose(fixture, 'Alan Turing', 'Make viewer');
    expect(dialogs.confirms).toHaveLength(0);
    const request = expectCall(backend, 'PATCH', `${LIST}u-alan/`);
    expect(request.request.body).toEqual({ role: 'viewer' });
    request.flush(member({ user_id: 'u-alan', display_name: 'Alan Turing', role: 'viewer' }));
    await flush(fixture);
    expect(toasts.messages()).toEqual(['Alan Turing is now Viewer.']);
  });

  it('asks before making someone an owner and does nothing when declined', async () => {
    const { fixture, backend, dialogs } = await setup();
    dialogs.answers.push(false);
    await choose(fixture, 'Alan Turing', 'Make owner');
    expect(dialogs.confirms[0]?.title).toBe('Make Alan Turing an owner?');
    backend.expectNone(() => true);
  });

  it('puts the old role back and explains the last-owner rule', async () => {
    const { fixture, backend, toasts } = await setup();
    await choose(fixture, 'Grace Hopper', 'Make editor');
    const row = screen.getByText('Grace Hopper').closest('li');
    expect(row?.textContent).toContain('Editor');
    fail(expectCall(backend, 'PATCH', `${LIST}u-grace/`), 'LAST_OWNER', 409);
    await flush(fixture);
    expect(toasts.shown[0]).toEqual({
      tone: 'error',
      message: 'A workspace needs at least one owner. Make someone else an owner first.',
    });
    const members = fixture.debugElement.injector.get(MembersStore);
    expect(members.items().find((item) => item.user_id === 'u-grace')?.role).toBe('owner');
    // The list is reloaded so the owner count is current.
    expectCall(backend, 'GET', LIST).flush(page(team()));
    await flush(fixture);
  });

  it('reloads the workspace when the server says the role changed', async () => {
    const { fixture, backend, toasts, store } = await setup();
    await choose(fixture, 'Alan Turing', 'Make viewer');
    fail(expectCall(backend, 'PATCH', `${LIST}u-alan/`), 'FORBIDDEN', 403);
    await flush(fixture);
    expect(toasts.messages()).toEqual(['You do not have permission to do this.']);
    expectCall(backend, 'GET', WS).flush(workspace({ role: 'viewer' }));
    expectCall(backend, 'GET', LIST).flush(page(team('viewer')));
    await flush(fixture);
    expect(store.role()).toBe('viewer');
    expect(screen.queryByRole('button', { name: /^Actions for / })).toBeNull();
  });

  it('asks before stepping down and updates the own role', async () => {
    const { fixture, backend, dialogs, store, toasts } = await setup();
    await choose(fixture, 'Ada', 'Make editor');
    expect(dialogs.confirms[0]?.title).toBe('Step down as owner?');
    expect(dialogs.confirms[0]?.tone).toBe('danger');
    expectCall(backend, 'PATCH', `${LIST}${store.workspace()?.created_by ?? ''}/`).flush(
      member({ role: 'editor' }),
    );
    await flush(fixture);
    expect(store.role()).toBe('editor');
    expect(toasts.messages()).toEqual(['You are now Editor in this workspace.']);
  });

  it('removes a member after confirmation and moves focus to the heading', async () => {
    const { fixture, backend, dialogs, toasts } = await setup();
    await choose(fixture, 'Edsger Dijkstra', 'Remove from workspace');
    expect(dialogs.confirms[0]).toMatchObject({
      title: 'Remove Edsger Dijkstra?',
      tone: 'danger',
      confirmLabel: 'Remove member',
    });
    expectCall(backend, 'DELETE', `${LIST}u-edsger/`).flush(null, {
      status: 204,
      statusText: 'No Content',
    });
    await flush(fixture);
    expect(screen.queryByText('Edsger Dijkstra')).toBeNull();
    expect(toasts.messages()).toEqual(['Edsger Dijkstra was removed from the workspace.']);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Members' }));
  });

  it('keeps a member whose removal is declined or refused', async () => {
    const { fixture, backend, dialogs, toasts } = await setup();
    dialogs.answers.push(false);
    await choose(fixture, 'Edsger Dijkstra', 'Remove from workspace');
    backend.expectNone(() => true);

    await choose(fixture, 'Edsger Dijkstra', 'Remove from workspace');
    fail(expectCall(backend, 'DELETE', `${LIST}u-edsger/`), 'NOT_FOUND', 404);
    await flush(fixture);
    expect(toasts.shown[0]?.tone).toBe('error');
    expectCall(backend, 'GET', WS).flush(workspace());
    expectCall(backend, 'GET', LIST).flush(page(team()));
    await flush(fixture);
  });

  it('lets a viewer leave and returns to the workspace list', async () => {
    const { fixture, backend, dialogs, toasts } = await setup('viewer');
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    await flush(fixture);
    expect(dialogs.confirms[0]?.title).toBe('Leave Research Lab?');
    backend
      .expectOne((request) => request.method === 'DELETE')
      .flush(null, { status: 204, statusText: 'No Content' });
    await flush(fixture);
    expect(toasts.messages()).toEqual(['You left Research Lab.']);
    expect(navigate).toHaveBeenCalledWith(['/workspaces']);
  });

  it('stays when leaving is declined or refused', async () => {
    const { fixture, backend, dialogs, toasts } = await setup('editor');
    dialogs.answers.push(false);
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    await flush(fixture);
    backend.expectNone(() => true);

    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    await flush(fixture);
    fail(
      backend.expectOne((request) => request.method === 'DELETE'),
      'LAST_OWNER',
      409,
    );
    await flush(fixture);
    expect(toasts.shown[0]?.tone).toBe('error');
    expectCall(backend, 'GET', LIST).flush(page(team('editor')));
    await flush(fixture);
  });

  it('explains the last-owner rule and blocks leaving and stepping down', async () => {
    const members = team().map((item) =>
      item.user_id === 'u-grace' ? { ...item, role: 'editor' as const } : item,
    );
    const { fixture } = await setup('owner', members);
    expect(screen.getByText(/You are the only owner/)).toBeTruthy();
    fireEvent.click(actionsFor('Ada'));
    await fixture.whenStable();
    expect(
      screen.getByRole('menuitem', { name: 'Leave workspace' }).getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      screen.getByRole('menuitem', { name: 'Make viewer' }).getAttribute('aria-disabled'),
    ).toBe('true');
  });

  it('works with the keyboard alone', async () => {
    const { fixture, backend, dialogs } = await setup();
    const trigger = actionsFor('Alan Turing');
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    await fixture.whenStable();
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Make owner' }));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'End' });
    expect(document.activeElement).toBe(
      screen.getByRole('menuitem', { name: 'Remove from workspace' }),
    );
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Enter' });
    await flush(fixture);
    expect(dialogs.confirms[0]?.title).toBe('Remove Alan Turing?');
    expectCall(backend, 'DELETE', `${LIST}u-alan/`).flush(null, {
      status: 204,
      statusText: 'No Content',
    });
    await flush(fixture);
  });

  it('shows a load error with a retry and loads more members', async () => {
    const { fixture, backend } = await setup('owner', team(), 'c2');
    fireEvent.click(screen.getByRole('button', { name: 'Load more members' }));
    fail(expectCall(backend, 'GET', LIST), 'INTERNAL_ERROR', 500);
    await flush(fixture);
    expect(screen.getByRole('alert').textContent).toContain('Something went wrong');

    fireEvent.click(screen.getByRole('button', { name: 'Load more members' }));
    expectCall(backend, 'GET', LIST).flush(page([member({ user_id: 'u-9', display_name: 'Zed' })]));
    await flush(fixture);
    expect(screen.getByText('Zed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Load more members' })).toBeNull();
  });

  it('shows an error state when the list cannot be loaded', async () => {
    const dialogs = new FakeDialogs();
    const view = await render(MembersPage, {
      providers: [
        ...provideApiTesting(),
        provideRouter([]),
        WorkspaceStore,
        { provide: DialogService, useValue: dialogs },
        { provide: ToastService, useValue: new FakeToasts() },
      ],
    });
    const backend = TestBed.inject(HttpTestingController);
    expect(screen.getByRole('status').textContent).toContain('Loading members');
    const store = TestBed.inject(WorkspaceStore);
    const opened = store.load('research-lab');
    expectCall(backend, 'GET', WS).flush(workspace());
    await opened;
    await view.fixture.whenStable();
    fail(expectCall(backend, 'GET', LIST), 'INTERNAL_ERROR', 500);
    await flush(view.fixture);
    expect(screen.getByRole('alert').textContent).toContain('Members could not be loaded');

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expectCall(backend, 'GET', LIST).flush(page([]));
    await flush(view.fixture);
    expect(screen.getByText('No members to show')).toBeTruthy();
  });

  it('keeps keyboard focus in the list when the last page loads', async () => {
    const { fixture, backend } = await setup('owner', team(), 'c2');
    const button = screen.getByRole('button', { name: 'Load more members' });
    button.focus();
    fireEvent.click(button);
    expectCall(backend, 'GET', LIST).flush(page([member({ user_id: 'u-9', display_name: 'Zed' })]));
    await flush(fixture);
    expect(screen.queryByRole('button', { name: 'Load more members' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByText('Zed').closest('li'));
  });

  describe('ownership transfer', () => {
    const TRANSFER = '/workspaces/research-lab/ownership-transfer/';

    /** Opens the transfer dialog for `name`; it stays open until `close` emits. */
    async function openTransfer(name = 'Alan Turing') {
      const view = await setup();
      const close = new Subject<unknown>();
      view.dialogs.closeWith = close;
      await choose(view.fixture, name, 'Transfer ownership');
      const opened = view.dialogs.opened[0];
      const data = opened?.data as TransferOwnershipDialogData;
      return { ...view, close, opened, data };
    }

    it('is offered on the rows of the other members only', async () => {
      const { fixture } = await setup();
      for (const name of ['Grace Hopper', 'Alan Turing', 'Edsger Dijkstra']) {
        fireEvent.click(actionsFor(name));
        await fixture.whenStable();
        expect(screen.getByRole('menuitem', { name: 'Transfer ownership' })).toBeTruthy();
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
        await fixture.whenStable();
      }
      fireEvent.click(actionsFor('Ada'));
      await fixture.whenStable();
      expect(screen.queryByRole('menuitem', { name: 'Transfer ownership' })).toBeNull();
    });

    it.each(['editor', 'viewer'] as const)('is not offered to an %s', async (role) => {
      await setup(role);
      expect(screen.queryByRole('menuitem', { name: 'Transfer ownership' })).toBeNull();
      expect(screen.queryByRole('button', { name: /^Actions for / })).toBeNull();
    });

    it('opens the dialog for the chosen member and sends nothing when cancelled', async () => {
      const { fixture, close, opened, data, toasts } = await openTransfer();
      expect(opened?.component).toBe(TransferOwnershipDialog);
      expect(data.member.display_name).toBe('Alan Turing');
      expect(data.workspaceName).toBe('Research Lab');
      close.next(undefined);
      await flush(fixture);
      expect(toasts.shown).toEqual([]);
    });

    it('hands over, updates the list and the own role, and confirms politely', async () => {
      const { fixture, backend, close, data, toasts, store } = await openTransfer();
      const transferred = data.transfer('viewer');
      const request = expectCall(backend, 'POST', TRANSFER);
      expect(request.request.body).toEqual({ user_id: 'u-alan', own_role: 'viewer' });
      request.flush({
        owner: member({
          user_id: 'u-alan',
          display_name: 'Alan Turing',
          email: 'alan@example.com',
          role: 'owner',
        }),
        previous_owner: member({ role: 'viewer' }),
      });
      expect((await transferred).status).toBe('done');
      close.next('viewer');
      await flush(fixture);

      expect(store.role()).toBe('viewer');
      expect(screen.queryByRole('button', { name: /^Actions for / })).toBeNull();
      expect(screen.queryByRole('link', { name: 'Invite people' })).toBeNull();
      expect(screen.getByText('Alan Turing').closest('li')?.textContent).toContain('Owner');
      expect(screen.getByText('(you)').closest('li')?.textContent).toContain('Viewer');
      expect(toasts.shown).toEqual([
        { tone: 'success', message: 'Alan Turing is now an owner. You are now Viewer.' },
      ]);
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Members' }));
    });

    it('neither demotes nor announces a transfer that was not sent', async () => {
      const { fixture, backend, close, data, toasts, store } = await openTransfer();
      // A role change of the recipient is still running.
      await choose(fixture, 'Alan Turing', 'Make viewer');
      expect(await data.transfer('editor')).toEqual({ status: 'busy' });
      backend.expectNone((request) => request.method === 'POST');
      expect(store.role()).toBe('owner');
      expect(toasts.shown).toEqual([]);
      expectCall(backend, 'PATCH', `${LIST}u-alan/`).flush(
        member({ user_id: 'u-alan', display_name: 'Alan Turing', role: 'viewer' }),
      );
      await flush(fixture);
      close.next(undefined);
      await flush(fixture);
      expect(store.role()).toBe('owner');
    });

    it('reloads the workspace and the list when access changed', async () => {
      const { fixture, backend, close, data, toasts, store } = await openTransfer();
      const transferred = data.transfer('editor');
      fail(expectCall(backend, 'POST', TRANSFER), 'FORBIDDEN', 403);
      expect(await transferred).toMatchObject({ status: 'failed', error: { reason: 'FORBIDDEN' } });
      // The dialog shows the error; the page does not add a toast.
      expect(toasts.shown).toEqual([]);
      expectCall(backend, 'GET', WS).flush(workspace({ role: 'editor' }));
      expectCall(backend, 'GET', LIST).flush(page(team('editor')));
      await flush(fixture);
      expect(store.role()).toBe('editor');
      close.next(undefined);
      await flush(fixture);
    });

    it('keeps the list when the recipient cannot take over', async () => {
      const { fixture, backend, close, data, toasts, store } = await openTransfer();
      const transferred = data.transfer('editor');
      fail(expectCall(backend, 'POST', TRANSFER), 'INACTIVE_USER', 409);
      expect(await transferred).toMatchObject({
        status: 'failed',
        error: { reason: 'INACTIVE_USER' },
      });
      expect(toasts.shown).toEqual([]);
      expect(store.role()).toBe('owner');
      backend.expectNone(() => true);
      close.next(undefined);
      await flush(fixture);
    });

    it('reloads quietly when the session changed meanwhile', async () => {
      const { fixture, backend, close, data, toasts } = await openTransfer();
      vi.spyOn(TestBed.inject(MembersApi), 'transferOwnership').mockReturnValueOnce(
        throwError(superseded),
      );
      expect(await data.transfer('editor')).toMatchObject({
        status: 'failed',
        error: { reason: 'SESSION_CHANGED' },
      });
      close.next(undefined);
      await flush(fixture);
      expect(toasts.shown).toEqual([]);
      expectCall(backend, 'GET', WS).flush(workspace());
      expectCall(backend, 'GET', LIST).flush(page(team()));
      await flush(fixture);
    });
  });

  it('reports nothing when the session changed during an action', async () => {
    const { fixture, backend, toasts } = await setup();
    vi.spyOn(TestBed.inject(MembersApi), 'updateRole').mockReturnValueOnce(throwError(superseded));
    await choose(fixture, 'Alan Turing', 'Make viewer');
    await flush(fixture);
    expect(toasts.shown).toEqual([]);
    expectCall(backend, 'GET', WS).flush(workspace());
    expectCall(backend, 'GET', LIST).flush(page(team()));
    await flush(fixture);
  });
});
