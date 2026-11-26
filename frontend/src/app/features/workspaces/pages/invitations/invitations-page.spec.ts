import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { fireEvent, render, screen } from '@testing-library/angular';

import type { Invitation, Role } from '../../../../core/http/api-schema';
import { provideApiTesting, settle } from '../../../../core/testing/http-testing';
import { DialogService, ToastService } from '../../../../shared/ui';
import { InvitationsStore } from '../../data/invitations.store';
import { WorkspaceStore } from '../../data/workspace.store';
import {
  FakeDialogs,
  FakeToasts,
  expectCall,
  fail,
  invitation,
  page,
  workspace,
  superseded,
} from '../../testing/workspace-testing';
import { InvitationsApi } from '../../../../core/http/invitations-api';
import { throwError } from 'rxjs';
import { InvitationsPage } from './invitations-page';

const WS = '/workspaces/research-lab/';
const LIST = '/workspaces/research-lab/invitations/';

interface Stable {
  whenStable(): Promise<unknown>;
}

async function flush(fixture: Stable): Promise<void> {
  await settle();
  await fixture.whenStable();
  await settle();
}

async function setup(
  role: Role = 'owner',
  items: Invitation[] = [invitation(), invitation({ id: 'inv-2', email: 'b@example.com' })],
) {
  const dialogs = new FakeDialogs();
  const toasts = new FakeToasts();
  const view = await render(InvitationsPage, {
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
  await view.fixture.whenStable();
  if (role === 'owner') {
    expectCall(backend, 'GET', LIST).flush(page(items));
  }
  await flush(view.fixture);
  return { ...view, backend, dialogs, toasts, store };
}

function emailInput(): HTMLInputElement {
  return screen.getByLabelText('Email address');
}

function typeEmail(value: string): void {
  fireEvent.input(emailInput(), { target: { value } });
}

function submit(): void {
  fireEvent.submit(emailInput().closest('form') ?? document.body);
}

describe('InvitationsPage', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it.each(['editor', 'viewer'] as const)('tells an %s that only owners invite', async (role) => {
    await setup(role);
    expect(screen.getByRole('heading', { name: 'Only owners manage invitations' })).toBeTruthy();
    expect(screen.queryByLabelText('Email address')).toBeNull();
  });

  it('lists pending invitations with their roles and expiry', async () => {
    await setup();
    expect(screen.getByText('shannon@example.com')).toBeTruthy();
    expect(screen.getByText('b@example.com')).toBeTruthy();
    expect(screen.getAllByText(/^Expires /)).toHaveLength(2);
    expect(
      screen.getByRole('button', { name: 'Revoke the invitation for b@example.com' }),
    ).toBeTruthy();
  });

  it('shows the empty state', async () => {
    await setup('owner', []);
    expect(screen.getByText('No pending invitations')).toBeTruthy();
  });

  it('validates the address before sending', async () => {
    const { fixture, backend } = await setup();
    submit();
    await flush(fixture);
    expect(screen.getByText('Enter the email address to invite.')).toBeTruthy();
    expect(emailInput().getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(emailInput());

    typeEmail('not-an-address');
    submit();
    await flush(fixture);
    expect(screen.getByText(/Enter a valid email address/)).toBeTruthy();
    backend.expectNone(() => true);
  });

  it('sends with the chosen role and confirms without revealing whether an account exists', async () => {
    const { fixture, backend } = await setup();
    typeEmail('  mary@example.com ');
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'viewer' } });
    await flush(fixture);
    expect(screen.getByText(/Reads maps/)).toBeTruthy();
    submit();
    await flush(fixture);
    const request = expectCall(backend, 'POST', LIST);
    expect(request.request.body).toEqual({ email: 'mary@example.com', role: 'viewer' });
    request.flush(invitation({ id: 'inv-9', email: 'mary@example.com', role: 'viewer' }), {
      status: 201,
      statusText: 'Created',
    });
    await flush(fixture);
    expect(screen.getByRole('status').textContent).toContain(
      'Invitation sent to mary@example.com.',
    );
    expect(screen.getAllByRole('listitem')[0]?.textContent).toContain('mary@example.com');
    expect(emailInput().value).toBe('');
    expect(document.activeElement).toBe(emailInput());

    typeEmail('n');
    await flush(fixture);
    expect(screen.queryByText(/Invitation sent to/)).toBeNull();
  });

  it('shows an existing member on the email field', async () => {
    const { fixture, backend } = await setup();
    typeEmail('grace@example.com');
    submit();
    await flush(fixture);
    fail(expectCall(backend, 'POST', LIST), 'ALREADY_MEMBER', 409);
    await flush(fixture);
    expect(screen.getByText('This person is already a member of the workspace.')).toBeTruthy();
    expect(document.activeElement).toBe(emailInput());

    typeEmail('grace2@example.com');
    await flush(fixture);
    expect(screen.queryByText('This person is already a member of the workspace.')).toBeNull();
  });

  it('shows a rejected address on the email field', async () => {
    const { fixture, backend } = await setup();
    typeEmail('mary@example.com');
    submit();
    await flush(fixture);
    fail(expectCall(backend, 'POST', LIST), 'INVALID_PAYLOAD', 422, {
      errors: { email: ['Enter a valid email address.'] },
    });
    await flush(fixture);
    expect(screen.getByText(/This address cannot be invited/)).toBeTruthy();
  });

  it('shows the wait time when sending is rate limited', async () => {
    const { fixture, backend } = await setup();
    typeEmail('mary@example.com');
    submit();
    await flush(fixture);
    fail(expectCall(backend, 'POST', LIST), 'RATE_LIMITED', 429, {}, { 'Retry-After': '120' });
    await flush(fixture);
    const banner = screen.getByRole('alert');
    expect(banner.textContent).toContain('Try again in 120 seconds.');
    expect(document.activeElement).toBe(banner);
  });

  it('reloads the workspace when sending is forbidden', async () => {
    const { fixture, backend, store } = await setup();
    typeEmail('mary@example.com');
    submit();
    await flush(fixture);
    fail(expectCall(backend, 'POST', LIST), 'FORBIDDEN', 403);
    await flush(fixture);
    expectCall(backend, 'GET', WS).flush(workspace({ role: 'editor' }));
    await flush(fixture);
    expect(store.role()).toBe('editor');
    expect(screen.getByRole('heading', { name: 'Only owners manage invitations' })).toBeTruthy();
  });

  it('revokes after confirmation with the keyboard', async () => {
    const { fixture, backend, dialogs, toasts } = await setup();
    const revoke = screen.getByRole('button', { name: 'Revoke the invitation for b@example.com' });
    revoke.focus();
    fireEvent.click(revoke);
    await flush(fixture);
    expect(dialogs.confirms[0]).toMatchObject({ title: 'Revoke this invitation?', tone: 'danger' });
    expect(screen.queryByText('b@example.com')).toBeNull();
    expectCall(backend, 'DELETE', `${LIST}inv-2/`).flush(null, {
      status: 204,
      statusText: 'No Content',
    });
    await flush(fixture);
    expect(toasts.messages()).toEqual(['The invitation for b@example.com was revoked.']);
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: 'Pending invitations' }),
    );
  });

  it('keeps the invitation when revoking is declined', async () => {
    const { fixture, backend, dialogs } = await setup();
    dialogs.answers.push(false);
    fireEvent.click(
      screen.getByRole('button', { name: 'Revoke the invitation for b@example.com' }),
    );
    await flush(fixture);
    backend.expectNone(() => true);
    expect(screen.getByText('b@example.com')).toBeTruthy();
  });

  it('puts the invitation back when revoking fails', async () => {
    const { fixture, backend, toasts } = await setup();
    fireEvent.click(
      screen.getByRole('button', { name: 'Revoke the invitation for b@example.com' }),
    );
    await flush(fixture);
    fail(expectCall(backend, 'DELETE', `${LIST}inv-2/`), 'INTERNAL_ERROR', 500);
    await flush(fixture);
    expect(screen.getByText('b@example.com')).toBeTruthy();
    expect(toasts.shown[0]?.tone).toBe('error');
  });

  it('explains an invitation that is already gone', async () => {
    const { fixture, backend, toasts } = await setup();
    fireEvent.click(
      screen.getByRole('button', { name: 'Revoke the invitation for b@example.com' }),
    );
    await flush(fixture);
    fail(expectCall(backend, 'DELETE', `${LIST}inv-2/`), 'NOT_FOUND', 404);
    await flush(fixture);
    expect(toasts.messages()).toEqual([
      'That invitation was already accepted, revoked or expired.',
    ]);
    expectCall(backend, 'GET', WS).flush(workspace());
    await flush(fixture);
  });

  it('reloads the workspace when revoking is forbidden', async () => {
    const { fixture, backend } = await setup();
    fireEvent.click(
      screen.getByRole('button', { name: 'Revoke the invitation for b@example.com' }),
    );
    await flush(fixture);
    fail(expectCall(backend, 'DELETE', `${LIST}inv-2/`), 'FORBIDDEN', 403);
    await flush(fixture);
    expectCall(backend, 'GET', WS).flush(workspace());
    await flush(fixture);
  });

  it('retries a failed list and loads more', async () => {
    const dialogs = new FakeDialogs();
    const view = await render(InvitationsPage, {
      providers: [
        ...provideApiTesting(),
        provideRouter([]),
        WorkspaceStore,
        { provide: DialogService, useValue: dialogs },
        { provide: ToastService, useValue: new FakeToasts() },
      ],
    });
    const backend = TestBed.inject(HttpTestingController);
    const opened = TestBed.inject(WorkspaceStore).load('research-lab');
    expectCall(backend, 'GET', WS).flush(workspace());
    await opened;
    await view.fixture.whenStable();
    expect(screen.getByText('Loading invitations…')).toBeTruthy();
    fail(expectCall(backend, 'GET', LIST), 'INTERNAL_ERROR', 500);
    await flush(view.fixture);
    expect(screen.getByText('Invitations could not be loaded')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expectCall(backend, 'GET', LIST).flush(page([invitation()], 'c2'));
    await flush(view.fixture);

    fireEvent.click(screen.getByRole('button', { name: 'Load more invitations' }));
    fail(expectCall(backend, 'GET', LIST), 'INTERNAL_ERROR', 500);
    await flush(view.fixture);
    expect(screen.getByText(/Something went wrong/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Load more invitations' }));
    expectCall(backend, 'GET', LIST).flush(
      page([invitation({ id: 'inv-3', email: 'z@example.com' })]),
    );
    await flush(view.fixture);
    expect(screen.getByText('z@example.com')).toBeTruthy();
  });

  it('highlights invitations that expire within a day', async () => {
    const soon = new Date(Date.now() + 3 * 3600_000).toISOString();
    await setup('owner', [invitation({ expires_at: soon })]);
    expect(screen.getByText(/^Expires /).classList.contains('soon')).toBe(true);
  });

  it('keeps keyboard focus in the list when the last page loads', async () => {
    const { fixture, backend } = await setup('owner', [invitation()]);
    expect(screen.queryByRole('button', { name: 'Load more invitations' })).toBeNull();
    const store = fixture.debugElement.injector.get(InvitationsStore);
    const reloaded = store.load('research-lab');
    expectCall(backend, 'GET', LIST).flush(page([invitation()], 'c2'));
    await reloaded;
    await flush(fixture);
    const button = screen.getByRole('button', { name: 'Load more invitations' });
    button.focus();
    fireEvent.click(button);
    expectCall(backend, 'GET', LIST).flush(
      page([invitation({ id: 'inv-3', email: 'z@example.com' })]),
    );
    await flush(fixture);
    expect(screen.queryByRole('button', { name: 'Load more invitations' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByText('z@example.com').closest('li'));
  });

  it('moves focus to the list heading when the last page adds nothing', async () => {
    const { fixture, backend } = await setup('owner', [invitation()]);
    const store = fixture.debugElement.injector.get(InvitationsStore);
    const reloaded = store.load('research-lab');
    expectCall(backend, 'GET', LIST).flush(page([invitation()], 'c2'));
    await reloaded;
    await flush(fixture);
    fireEvent.click(screen.getByRole('button', { name: 'Load more invitations' }));
    expectCall(backend, 'GET', LIST).flush(page([]));
    await flush(fixture);
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: 'Pending invitations' }),
    );
  });

  it('reports nothing when the session changed while sending or revoking', async () => {
    const { fixture, backend, toasts } = await setup();
    const api = TestBed.inject(InvitationsApi);
    vi.spyOn(api, 'create').mockReturnValueOnce(throwError(superseded));
    typeEmail('mary@example.com');
    submit();
    await flush(fixture);
    expect(screen.queryByRole('alert')).toBeNull();
    expectCall(backend, 'GET', WS).flush(workspace());
    await flush(fixture);

    vi.spyOn(api, 'revoke').mockReturnValueOnce(throwError(superseded));
    fireEvent.click(
      screen.getByRole('button', { name: 'Revoke the invitation for b@example.com' }),
    );
    await flush(fixture);
    expect(toasts.shown).toEqual([]);
    expectCall(backend, 'GET', LIST).flush(page([invitation()]));
    expectCall(backend, 'GET', WS).flush(workspace());
    await flush(fixture);
  });
});
