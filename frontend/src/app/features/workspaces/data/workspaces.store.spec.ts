import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';

import { provideApiTesting, settle } from '../../../core/testing/http-testing';
import { expectCall, fail, page, workspace, superseded } from '../testing/workspace-testing';
import { WorkspacesApi } from '../../../core/http/workspaces-api';
import { throwError } from 'rxjs';
import { WORKSPACE_PAGE_SIZE, WorkspacesStore } from './workspaces.store';

function setup() {
  TestBed.configureTestingModule({ providers: [...provideApiTesting(), WorkspacesStore] });
  return {
    store: TestBed.inject(WorkspacesStore),
    backend: TestBed.inject(HttpTestingController),
  };
}

describe('WorkspacesStore', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('loads the first page newest first and reports whether more exist', async () => {
    const { store, backend } = setup();
    expect(store.status()).toBe('idle');

    const done = store.load();
    expect(store.status()).toBe('loading');
    const request = expectCall(backend, 'GET', '/workspaces/');
    expect(request.request.params.get('ordering')).toBe('-created_at');
    expect(request.request.params.get('page_size')).toBe(String(WORKSPACE_PAGE_SIZE));
    expect(request.request.params.has('cursor')).toBe(false);
    request.flush(page([workspace()], 'c2'));
    await done;

    expect(store.status()).toBe('ready');
    expect(store.items()).toHaveLength(1);
    expect(store.hasMore()).toBe(true);
    expect(store.isEmpty()).toBe(false);
  });

  it('appends the next page with its cursor and stops after the last one', async () => {
    const { store, backend } = setup();
    const first = store.load();
    expectCall(backend, 'GET', '/workspaces/').flush(page([workspace()], 'c2'));
    await first;

    const more = store.loadMore();
    expect(store.loadingMore()).toBe(true);
    // A second call while a page is loading does nothing.
    await store.loadMore();
    const request = expectCall(backend, 'GET', '/workspaces/');
    expect(request.request.params.get('cursor')).toBe('c2');
    request.flush(page([workspace({ id: 'w2', slug: 'b', name: 'B' })]));
    await more;

    expect(store.items().map((item) => item.slug)).toEqual(['research-lab', 'b']);
    expect(store.hasMore()).toBe(false);
    await store.loadMore();
    backend.expectNone(() => true);
  });

  it('keeps loaded items when a later page fails', async () => {
    const { store, backend } = setup();
    const first = store.load();
    expectCall(backend, 'GET', '/workspaces/').flush(page([workspace()], 'c2'));
    await first;

    const more = store.loadMore();
    fail(expectCall(backend, 'GET', '/workspaces/'), 'INTERNAL_ERROR', 500);
    await more;

    expect(store.items()).toHaveLength(1);
    expect(store.moreError()?.reason).toBe('INTERNAL_ERROR');
    expect(store.status()).toBe('ready');
  });

  it('shows an empty list and a failed first page', async () => {
    const { store, backend } = setup();
    const empty = store.load();
    expectCall(backend, 'GET', '/workspaces/').flush(page([]));
    await empty;
    expect(store.isEmpty()).toBe(true);

    const failed = store.load();
    fail(expectCall(backend, 'GET', '/workspaces/'), 'INTERNAL_ERROR', 500);
    await failed;
    expect(store.status()).toBe('error');
    expect(store.error()?.reason).toBe('INTERNAL_ERROR');
    expect(store.isEmpty()).toBe(false);
  });

  it('reloads with a new ordering and drops the answer of the superseded load', async () => {
    const { store, backend } = setup();
    const stale = store.load();
    const sorted = store.setOrdering('name');
    const requests = backend.match((request) => request.url === '/api/v1/workspaces/');
    expect(requests.map((request) => request.request.params.get('ordering'))).toEqual([
      '-created_at',
      'name',
    ]);
    requests[1]?.flush(page([workspace({ name: 'Alpha' })]));
    requests[0]?.flush(page([workspace({ name: 'Stale' })]));
    await Promise.all([stale, sorted]);

    expect(store.ordering()).toBe('name');
    expect(store.items().map((item) => item.name)).toEqual(['Alpha']);

    // Choosing the current ordering again does not reload.
    await store.setOrdering('name');
    backend.expectNone(() => true);
  });

  it('creates a workspace and reports failures', async () => {
    const { store, backend } = setup();
    const created = store.create('Atlas');
    expect(store.creating()).toBe(true);
    // A second submit while one is running is ignored.
    expect(await store.create('Atlas')).toBeNull();
    const request = expectCall(backend, 'POST', '/workspaces/');
    expect(request.request.body).toEqual({ name: 'Atlas' });
    request.flush(workspace({ name: 'Atlas', slug: 'atlas' }), {
      status: 201,
      statusText: 'Created',
    });
    expect((await created)?.slug).toBe('atlas');
    expect(store.creating()).toBe(false);

    const rejected = store.create('Bad');
    fail(expectCall(backend, 'POST', '/workspaces/'), 'EMAIL_NOT_VERIFIED', 403);
    expect(await rejected).toBeNull();
    expect(store.createError()?.reason).toBe('EMAIL_NOT_VERIFIED');

    store.clearCreateError();
    expect(store.createError()).toBeNull();
    await settle();
  });

  it('shows nothing when a create answers for another session', async () => {
    const { store } = setup();
    vi.spyOn(TestBed.inject(WorkspacesApi), 'create').mockReturnValueOnce(throwError(superseded));
    expect(await store.create('Atlas')).toBeNull();
    expect(store.createError()).toBeNull();
    expect(store.creating()).toBe(false);
  });
});
