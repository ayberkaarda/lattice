import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';

import { ApiError } from '../../../core/http/api-error';
import { provideApiTesting, settle } from '../../../core/testing/http-testing';
import { expectCall, fail, invitation, page, superseded } from '../testing/workspace-testing';
import { InvitationsApi } from '../../../core/http/invitations-api';
import { throwError } from 'rxjs';
import { INVITATION_PAGE_SIZE, InvitationsStore } from './invitations.store';

const LIST = '/workspaces/research-lab/invitations/';

function setup() {
  TestBed.configureTestingModule({ providers: [...provideApiTesting(), InvitationsStore] });
  return {
    store: TestBed.inject(InvitationsStore),
    backend: TestBed.inject(HttpTestingController),
  };
}

async function loaded(items = [invitation(), invitation({ id: 'inv-2', email: 'b@example.com' })]) {
  const context = setup();
  const done = context.store.load('research-lab');
  const request = expectCall(context.backend, 'GET', LIST);
  expect(request.request.params.get('page_size')).toBe(String(INVITATION_PAGE_SIZE));
  request.flush(page(items, 'c2'));
  await done;
  return context;
}

describe('InvitationsStore', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('lists pending invitations page by page', async () => {
    const { store, backend } = await loaded();
    expect(store.items()).toHaveLength(2);
    expect(store.hasMore()).toBe(true);
    expect(store.isEmpty()).toBe(false);

    const more = store.loadMore();
    const request = expectCall(backend, 'GET', LIST);
    expect(request.request.params.get('cursor')).toBe('c2');
    request.flush(page([]));
    await more;
  });

  it('puts a sent invitation on top and replaces an older one for the same address', async () => {
    const { store, backend } = await loaded();
    const sent = store.send('research-lab', { email: 'SHANNON@example.com', role: 'viewer' });
    expect(store.sending()).toBe(true);
    const request = expectCall(backend, 'POST', LIST);
    expect(request.request.body).toEqual({ email: 'SHANNON@example.com', role: 'viewer' });
    request.flush(invitation({ id: 'inv-9', email: 'shannon@example.com', role: 'viewer' }), {
      status: 201,
      statusText: 'Created',
    });
    const result = await sent;
    expect(result).not.toBeInstanceOf(ApiError);
    expect(store.items().map((item) => item.id)).toEqual(['inv-9', 'inv-2']);
    expect(store.sending()).toBe(false);
  });

  it.each([
    ['ALREADY_MEMBER', 409],
    ['RATE_LIMITED', 429],
    ['INVALID_PAYLOAD', 422],
    ['FORBIDDEN', 403],
  ] as const)('returns the error when sending fails with %s', async (reason, status) => {
    const { store, backend } = await loaded();
    const sent = store.send('research-lab', { email: 'x@example.com', role: 'editor' });
    fail(expectCall(backend, 'POST', LIST), reason, status);
    const result = await sent;
    expect(result).toBeInstanceOf(ApiError);
    expect((result as ApiError).reason).toBe(reason);
    expect(store.items()).toHaveLength(2);
  });

  it('revokes at once and keeps it gone when the server agrees', async () => {
    const { store, backend } = await loaded();
    const revoked = store.revoke('research-lab', 'inv-1');
    expect(store.items().map((item) => item.id)).toEqual(['inv-2']);
    expect(store.revoking()).toEqual(['inv-1']);
    expect(await store.revoke('research-lab', 'inv-1')).toBeNull();
    expectCall(backend, 'DELETE', `${LIST}inv-1/`).flush(null, {
      status: 204,
      statusText: 'No Content',
    });
    expect(await revoked).toBeNull();
    expect(store.revoking()).toEqual([]);
  });

  it('puts a revoked invitation back at its place when the server refuses', async () => {
    const { store, backend } = await loaded();
    const revoked = store.revoke('research-lab', 'inv-1');
    fail(expectCall(backend, 'DELETE', `${LIST}inv-1/`), 'FORBIDDEN', 403);
    expect((await revoked)?.reason).toBe('FORBIDDEN');
    expect(store.items().map((item) => item.id)).toEqual(['inv-1', 'inv-2']);
  });

  it('leaves an invitation out when the server no longer has it', async () => {
    const { store, backend } = await loaded();
    const revoked = store.revoke('research-lab', 'inv-2');
    fail(expectCall(backend, 'DELETE', `${LIST}inv-2/`), 'NOT_FOUND', 404);
    expect((await revoked)?.reason).toBe('NOT_FOUND');
    expect(store.items().map((item) => item.id)).toEqual(['inv-1']);
  });

  it('ignores revoking an unknown invitation', async () => {
    const { store, backend } = await loaded();
    expect(await store.revoke('research-lab', 'missing')).toBeNull();
    backend.expectNone(() => true);
  });

  it('shows an empty list', async () => {
    const { store, backend } = setup();
    const done = store.load('research-lab');
    expectCall(backend, 'GET', LIST).flush(page([]));
    await done;
    expect(store.isEmpty()).toBe(true);
  });

  it('does not bring back a revoked invitation that a newer one replaced', async () => {
    const { store, backend } = await loaded();
    const revoked = store.revoke('research-lab', 'inv-1');
    const sent = store.send('research-lab', { email: 'shannon@example.com', role: 'viewer' });
    expectCall(backend, 'POST', LIST).flush(
      invitation({ id: 'inv-9', email: 'shannon@example.com', role: 'viewer' }),
      { status: 201, statusText: 'Created' },
    );
    await sent;
    fail(expectCall(backend, 'DELETE', `${LIST}inv-1/`), 'FORBIDDEN', 403);
    await revoked;
    expect(store.items().map((item) => item.id)).toEqual(['inv-9', 'inv-2']);
  });

  it('keeps a sent invitation when an older list answer arrives', async () => {
    const { store, backend } = setup();
    const loading = store.load('research-lab');
    const stale = expectCall(backend, 'GET', LIST);
    const sent = store.send('research-lab', { email: 'new@example.com', role: 'editor' });
    expectCall(backend, 'POST', LIST).flush(invitation({ id: 'inv-9', email: 'new@example.com' }), {
      status: 201,
      statusText: 'Created',
    });
    await sent;
    stale.flush(page([]));
    await settle();
    expect(store.items().map((item) => item.id)).toEqual(['inv-9']);
    expectCall(backend, 'GET', LIST).flush(
      page([invitation({ id: 'inv-9', email: 'new@example.com' })]),
    );
    await loading;
    await settle();
    expect(store.items().map((item) => item.id)).toEqual(['inv-9']);
    expect(store.status()).toBe('ready');
  });

  it('appends later pages without duplicates, replaced or revoked invitations', async () => {
    const { store, backend } = await loaded();
    const revoked = store.revoke('research-lab', 'inv-2');
    expectCall(backend, 'DELETE', `${LIST}inv-2/`).flush(null, {
      status: 204,
      statusText: 'No Content',
    });
    await revoked;
    const more = store.loadMore();
    expectCall(backend, 'GET', LIST).flush(
      page([
        invitation({ id: 'inv-2', email: 'b@example.com' }),
        invitation({ id: 'inv-3', email: 'SHANNON@example.com' }),
        invitation({ id: 'inv-4', email: 'd@example.com' }),
      ]),
    );
    await more;
    expect(store.items().map((item) => item.id)).toEqual(['inv-1', 'inv-4']);
  });

  it('ignores answers for a workspace that is no longer open', async () => {
    const { store, backend } = await loaded();
    const sent = store.send('research-lab', { email: 'new@example.com', role: 'editor' });
    const switched = store.load('beta');
    expectCall(backend, 'GET', '/workspaces/beta/invitations/').flush(page([]));
    await switched;
    expectCall(backend, 'POST', LIST).flush(invitation({ id: 'inv-9', email: 'new@example.com' }), {
      status: 201,
      statusText: 'Created',
    });
    await sent;
    expect(store.items()).toEqual([]);
    const late = store.revoke('research-lab', 'inv-1');
    expectCall(backend, 'DELETE', `${LIST}inv-1/`).flush(null, { status: 204, statusText: '' });
    expect(await late).toBeNull();
    expect(store.items()).toEqual([]);
  });

  it('reads the list again when the session changed during a revoke', async () => {
    const { store, backend } = await loaded();
    vi.spyOn(TestBed.inject(InvitationsApi), 'revoke').mockReturnValueOnce(throwError(superseded));
    expect((await store.revoke('research-lab', 'inv-1'))?.reason).toBe('SESSION_CHANGED');
    expect(store.items().map((item) => item.id)).toEqual(['inv-2']);
    expectCall(backend, 'GET', LIST).flush(page([invitation()]));
    await settle();
    expect(store.items().map((item) => item.id)).toEqual(['inv-1']);
  });
});
