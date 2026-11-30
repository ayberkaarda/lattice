import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';

import { AuthStore } from '../../../core/auth/auth.store';
import type { Member } from '../../../core/http/api-schema';
import { TEST_USER, signIn } from '../../../core/testing/auth-fixtures';
import { provideApiTesting, settle } from '../../../core/testing/http-testing';
import { throwError } from 'rxjs';
import { expectCall, fail, member, page, superseded, team } from '../testing/workspace-testing';
import { MembersApi } from '../../../core/http/members-api';
import { MEMBER_PAGE_SIZE, MembersStore } from './members.store';

const LIST = '/workspaces/research-lab/members/';
const ALAN = '/workspaces/research-lab/members/u-alan/';

async function loaded(members = team(), next: string | null = null) {
  TestBed.configureTestingModule({ providers: [...provideApiTesting(), MembersStore] });
  const backend = TestBed.inject(HttpTestingController);
  await signIn(TestBed.inject(AuthStore), backend);
  const store = TestBed.inject(MembersStore);
  const done = store.load('research-lab');
  const request = expectCall(backend, 'GET', LIST);
  expect(request.request.params.get('page_size')).toBe(String(MEMBER_PAGE_SIZE));
  request.flush(page(members, next));
  await done;
  return { store, backend };
}

describe('MembersStore', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('finds the caller and counts owners', async () => {
    const { store } = await loaded();
    expect(store.self()?.email).toBe('ada@example.com');
    expect(store.ownerCount()).toBe(2);
    expect(store.isSoleOwner()).toBe(false);
    expect(store.hasMore()).toBe(false);
  });

  it('knows the caller is the only owner once the whole list is loaded', async () => {
    const members = team().map((item) =>
      item.user_id === 'u-grace' ? { ...item, role: 'editor' as const } : item,
    );
    const partial = await loaded(members, 'c2');
    expect(partial.store.isSoleOwner()).toBe(false);

    const more = partial.store.loadMore();
    expectCall(partial.backend, 'GET', LIST).flush(page([]));
    await more;
    expect(partial.store.isSoleOwner()).toBe(true);

    const reloaded = partial.store.reload();
    expectCall(partial.backend, 'GET', LIST).flush(page(members));
    await reloaded;
    expect(partial.store.items()).toHaveLength(4);
  });

  it('shows a new role at once and keeps the server answer', async () => {
    const { store, backend } = await loaded();
    const changed = store.changeRole('research-lab', 'u-alan', 'viewer');
    expect(store.items().find((item) => item.user_id === 'u-alan')?.role).toBe('viewer');
    expect(store.busy()['u-alan']).toBe('role');
    // Another change for the same row waits until this one is done.
    expect(await store.changeRole('research-lab', 'u-alan', 'owner')).toBeNull();

    const request = expectCall(backend, 'PATCH', ALAN);
    expect(request.request.body).toEqual({ role: 'viewer' });
    request.flush(member({ user_id: 'u-alan', display_name: 'Alan T.', role: 'viewer' }));
    expect(await changed).toBeNull();
    expect(store.items().find((item) => item.user_id === 'u-alan')?.display_name).toBe('Alan T.');
    expect(store.busy()['u-alan']).toBeUndefined();
  });

  it.each([
    ['LAST_OWNER', 409],
    ['FORBIDDEN', 403],
    ['INVALID_PAYLOAD', 422],
  ] as const)('puts the old role back when the server answers %s', async (reason, status) => {
    const { store, backend } = await loaded();
    const changed = store.changeRole('research-lab', 'u-alan', 'owner');
    fail(expectCall(backend, 'PATCH', ALAN), reason, status);
    expect((await changed)?.reason).toBe(reason);
    expect(store.items().find((item) => item.user_id === 'u-alan')?.role).toBe('editor');
    expect(store.busy()).toEqual({});
  });

  it('ignores role changes that change nothing', async () => {
    const { store, backend } = await loaded();
    expect(await store.changeRole('research-lab', 'u-alan', 'editor')).toBeNull();
    expect(await store.changeRole('research-lab', 'nobody', 'viewer')).toBeNull();
    backend.expectNone(() => true);
  });

  it('removes a member after the server agrees and keeps them on failure', async () => {
    const { store, backend } = await loaded();
    const failed = store.remove('research-lab', 'u-alan');
    expect(await store.remove('research-lab', 'u-alan')).toBeNull();
    fail(expectCall(backend, 'DELETE', ALAN), 'FORBIDDEN', 403);
    expect((await failed)?.reason).toBe('FORBIDDEN');
    expect(store.items()).toHaveLength(4);

    const removed = store.remove('research-lab', 'u-alan');
    expectCall(backend, 'DELETE', ALAN).flush(null, { status: 204, statusText: 'No Content' });
    expect(await removed).toBeNull();
    expect(store.items().map((item) => item.user_id)).not.toContain('u-alan');
  });

  it('leaves by removing the caller', async () => {
    const { store, backend } = await loaded();
    const left = store.leave('research-lab');
    const request = backend.expectOne(
      (call) => call.method === 'DELETE' && call.url.endsWith(`/members/${store.selfId() ?? ''}/`),
    );
    fail(request, 'LAST_OWNER', 409);
    expect((await left)?.reason).toBe('LAST_OWNER');
  });

  it('cannot leave without a session', async () => {
    TestBed.configureTestingModule({ providers: [...provideApiTesting(), MembersStore] });
    const store = TestBed.inject(MembersStore);
    expect(await store.leave('research-lab')).toBeNull();
    expect(store.selfId()).toBeNull();
    expect(store.self()).toBeNull();
  });

  it('does not touch another workspace list with late answers', async () => {
    const { store, backend } = await loaded();
    const changed = store.changeRole('research-lab', 'u-alan', 'viewer');
    const removed = store.remove('research-lab', 'u-edsger');
    const switched = store.load('beta');
    expectCall(backend, 'GET', '/workspaces/beta/members/').flush(page(team()));
    await switched;
    expect(store.busy()).toEqual({});
    expectCall(backend, 'PATCH', ALAN).flush(member({ user_id: 'u-alan', role: 'viewer' }));
    expectCall(backend, 'DELETE', '/workspaces/research-lab/members/u-edsger/').flush(null, {
      status: 204,
      statusText: 'No Content',
    });
    await Promise.all([changed, removed]);
    expect(store.items().find((item) => item.user_id === 'u-alan')?.role).toBe('editor');
    expect(store.items().map((item) => item.user_id)).toContain('u-edsger');
  });

  it('keeps a reloaded role when a failed change answers after the reload', async () => {
    const { store, backend } = await loaded();
    const changed = store.changeRole('research-lab', 'u-alan', 'viewer');
    const reloaded = store.reload();
    const fresh = team().map((item) =>
      item.user_id === 'u-alan' ? { ...item, role: 'owner' as const } : item,
    );
    expectCall(backend, 'GET', LIST).flush(page(fresh));
    await reloaded;
    fail(expectCall(backend, 'PATCH', ALAN), 'FORBIDDEN', 403);
    await changed;
    expect(store.items().find((item) => item.user_id === 'u-alan')?.role).toBe('owner');
  });

  it('acts on the confirmed workspace without touching the list of the open one', async () => {
    const { store, backend } = await loaded();
    const changed = store.changeRole('beta', 'u-alan', 'viewer');
    const removed = store.remove('beta', 'u-alan');
    expect(store.busy()).toEqual({});
    expectCall(backend, 'PATCH', '/workspaces/beta/members/u-alan/').flush(
      member({ user_id: 'u-alan', role: 'viewer' }),
    );
    fail(expectCall(backend, 'DELETE', '/workspaces/beta/members/u-alan/'), 'FORBIDDEN', 403);
    expect(await changed).toBeNull();
    expect((await removed)?.reason).toBe('FORBIDDEN');
    expect(store.items().find((item) => item.user_id === 'u-alan')?.role).toBe('editor');
  });
  describe('ownership transfer', () => {
    const TRANSFER = '/workspaces/research-lab/ownership-transfer/';

    function roleOf(store: MembersStore, userId: string): string | undefined {
      return store.items().find((item) => item.user_id === userId)?.role;
    }

    function answer(ownRole: 'editor' | 'viewer' = 'editor') {
      return {
        owner: member({ user_id: 'u-alan', display_name: 'Alan Turing', role: 'owner' }),
        previous_owner: member({ role: ownRole }),
      };
    }

    it('waits for the server, then shows both new roles', async () => {
      const { store, backend } = await loaded();
      const transferred = store.transferOwnership('research-lab', 'u-alan', 'viewer');
      // Nothing changes before the server agrees; both rows are busy meanwhile.
      expect(roleOf(store, 'u-alan')).toBe('editor');
      expect(store.busy()).toEqual({ 'u-alan': 'transfer', [TEST_USER.id]: 'transfer' });

      const request = expectCall(backend, 'POST', TRANSFER);
      expect(request.request.body).toEqual({ user_id: 'u-alan', own_role: 'viewer' });
      request.flush(answer('viewer'));
      expect(await transferred).toEqual({
        status: 'done',
        owner: answer('viewer').owner,
        previousOwner: answer('viewer').previous_owner,
      });
      expect(roleOf(store, 'u-alan')).toBe('owner');
      expect(roleOf(store, TEST_USER.id)).toBe('viewer');
      expect(store.self()?.role).toBe('viewer');
      expect(store.busy()).toEqual({});
    });

    it('reports a transfer it did not send while the caller or recipient is busy', async () => {
      const { store, backend } = await loaded();
      // Another transfer, a role change of the caller and a removal of the recipient.
      const first = store.transferOwnership('research-lab', 'u-alan', 'editor');
      expect(await store.transferOwnership('research-lab', 'u-edsger', 'editor')).toEqual({
        status: 'busy',
      });
      expectCall(backend, 'POST', TRANSFER).flush(answer());
      await first;

      const stepDown = store.changeRole('research-lab', TEST_USER.id, 'viewer');
      expect(await store.transferOwnership('research-lab', 'u-grace', 'editor')).toEqual({
        status: 'busy',
      });
      fail(expectCall(backend, 'PATCH', `${LIST}${TEST_USER.id}/`), 'LAST_OWNER', 409);
      await stepDown;

      const removal = store.remove('research-lab', 'u-grace');
      expect(await store.transferOwnership('research-lab', 'u-grace', 'editor')).toEqual({
        status: 'busy',
      });
      fail(expectCall(backend, 'DELETE', `${LIST}u-grace/`), 'FORBIDDEN', 403);
      await removal;
      backend.expectNone((request) => request.method === 'POST');
    });

    it('keeps the answer when a page read before the transfer arrives later', async () => {
      // The caller and the recipient are both on the second page.
      const later = (item: Member): boolean =>
        item.user_id === TEST_USER.id || item.user_id === 'u-alan';
      const secondPage = team().filter(later);
      const { store, backend } = await loaded(
        team().filter((item) => !later(item)),
        'c2',
      );
      expect(store.items()).toHaveLength(2);
      const more = store.loadMore();
      const pending = expectCall(backend, 'GET', LIST);

      const transferred = store.transferOwnership('research-lab', 'u-alan', 'viewer');
      expectCall(backend, 'POST', TRANSFER).flush(answer('viewer'));
      expect((await transferred).status).toBe('done');

      // The page was read before the transfer: the caller as owner, the recipient as editor.
      pending.flush(page(secondPage));
      await more;
      expect(roleOf(store, TEST_USER.id)).toBe('viewer');
      expect(roleOf(store, 'u-alan')).toBe('owner');
      expect(store.items()).toHaveLength(4);

      // A list read after the transfer is taken as it is.
      const reloaded = store.reload();
      const fresh = team().map((item) =>
        item.user_id === TEST_USER.id ? { ...item, role: 'editor' as const } : item,
      );
      expectCall(backend, 'GET', LIST).flush(page(fresh));
      await reloaded;
      expect(roleOf(store, TEST_USER.id)).toBe('editor');
    });

    it.each([
      ['FORBIDDEN', 403],
      ['NOT_FOUND', 404],
      ['INACTIVE_USER', 409],
      ['INVALID_PAYLOAD', 422],
      ['RATE_LIMITED', 429],
      ['SERVICE_UNAVAILABLE', 503],
    ] as const)('keeps every role when the server answers %s', async (reason, status) => {
      const { store, backend } = await loaded();
      const transferred = store.transferOwnership('research-lab', 'u-alan', 'editor');
      // A POST is never retried, so a 503 is reported at once like the others.
      fail(expectCall(backend, 'POST', TRANSFER), reason, status);
      expect(await transferred).toMatchObject({ status: 'failed', error: { reason } });
      expect(roleOf(store, 'u-alan')).toBe('editor');
      expect(roleOf(store, TEST_USER.id)).toBe('owner');
      expect(store.busy()).toEqual({});
    });

    it('transfers in the confirmed workspace without touching the open list', async () => {
      const { store, backend } = await loaded();
      const transferred = store.transferOwnership('beta', 'u-alan', 'editor');
      expect(store.busy()).toEqual({});
      expectCall(backend, 'POST', '/workspaces/beta/ownership-transfer/').flush(answer());
      expect((await transferred).status).toBe('done');
      expect(roleOf(store, 'u-alan')).toBe('editor');
    });

    it('drops a late answer after another workspace opened', async () => {
      const { store, backend } = await loaded();
      const transferred = store.transferOwnership('research-lab', 'u-alan', 'editor');
      const switched = store.load('beta');
      expectCall(backend, 'GET', '/workspaces/beta/members/').flush(page(team()));
      await switched;
      expectCall(backend, 'POST', TRANSFER).flush(answer());
      expect((await transferred).status).toBe('done');
      expect(roleOf(store, 'u-alan')).toBe('editor');
      expect(store.busy()).toEqual({});
    });

    it('reads the list again when the session changed meanwhile', async () => {
      const { store, backend } = await loaded();
      vi.spyOn(TestBed.inject(MembersApi), 'transferOwnership').mockReturnValueOnce(
        throwError(superseded),
      );
      expect(await store.transferOwnership('research-lab', 'u-alan', 'editor')).toMatchObject({
        status: 'failed',
        error: { reason: 'SESSION_CHANGED' },
      });
      expect(store.busy()).toEqual({});
      expectCall(backend, 'GET', LIST).flush(page(team()));
      await settle();
    });
  });

  it('appends later pages without members it already shows or removed', async () => {
    const { store, backend } = await loaded(team(), 'c2');
    const removed = store.remove('research-lab', 'u-edsger');
    expectCall(backend, 'DELETE', '/workspaces/research-lab/members/u-edsger/').flush(null, {
      status: 204,
      statusText: 'No Content',
    });
    await removed;
    const more = store.loadMore();
    expectCall(backend, 'GET', LIST).flush(
      page([
        member({ user_id: 'u-alan' }),
        member({ user_id: 'u-edsger' }),
        member({ user_id: 'u-new' }),
      ]),
    );
    await more;
    expect(store.items().map((item) => item.user_id)).toEqual([
      TEST_USER.id,
      'u-grace',
      'u-alan',
      'u-new',
    ]);
  });

  describe('when the session changed while a call ran', () => {
    it('reads the first page again instead of failing', async () => {
      TestBed.configureTestingModule({ providers: [...provideApiTesting(), MembersStore] });
      const backend = TestBed.inject(HttpTestingController);
      vi.spyOn(TestBed.inject(MembersApi), 'list').mockReturnValueOnce(throwError(superseded));
      const store = TestBed.inject(MembersStore);
      const done = store.load('research-lab');
      await settle();
      expectCall(backend, 'GET', LIST).flush(page(team()));
      await done;
      expect(store.status()).toBe('ready');
      expect(store.error()).toBeNull();
    });

    it('shows no error for a later page', async () => {
      const { store } = await loaded(team(), 'c2');
      vi.spyOn(TestBed.inject(MembersApi), 'list').mockReturnValueOnce(throwError(superseded));
      await store.loadMore();
      expect(store.moreError()).toBeNull();
      expect(store.loadingMore()).toBe(false);
    });

    it('neither keeps nor undoes a role change, and reads the list again', async () => {
      const { store, backend } = await loaded();
      vi.spyOn(TestBed.inject(MembersApi), 'updateRole').mockReturnValueOnce(
        throwError(superseded),
      );
      const error = await store.changeRole('research-lab', 'u-alan', 'viewer');
      expect(error?.reason).toBe('SESSION_CHANGED');
      const fresh = team().map((item) =>
        item.user_id === 'u-alan' ? { ...item, role: 'owner' as const } : item,
      );
      expectCall(backend, 'GET', LIST).flush(page(fresh));
      await settle();
      expect(store.items().find((item) => item.user_id === 'u-alan')?.role).toBe('owner');
    });

    it('reads the list again after a removal', async () => {
      const { store, backend } = await loaded();
      vi.spyOn(TestBed.inject(MembersApi), 'remove').mockReturnValueOnce(throwError(superseded));
      expect((await store.remove('research-lab', 'u-alan'))?.reason).toBe('SESSION_CHANGED');
      expect(store.busy()).toEqual({});
      expectCall(backend, 'GET', LIST).flush(page(team()));
      await settle();
    });
  });
});
