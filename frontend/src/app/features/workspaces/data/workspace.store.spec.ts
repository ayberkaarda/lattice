import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';

import { provideApiTesting, settle } from '../../../core/testing/http-testing';
import { expectCall, fail, workspace, superseded } from '../testing/workspace-testing';
import { WorkspacesApi } from '../../../core/http/workspaces-api';
import { throwError } from 'rxjs';
import { WorkspaceStore } from './workspace.store';

const PATH = '/workspaces/research-lab/';

function setup() {
  TestBed.configureTestingModule({ providers: [...provideApiTesting(), WorkspaceStore] });
  return {
    store: TestBed.inject(WorkspaceStore),
    backend: TestBed.inject(HttpTestingController),
  };
}

async function opened(role: 'owner' | 'editor' | 'viewer' = 'owner') {
  const context = setup();
  const done = context.store.load('research-lab');
  expectCall(context.backend, 'GET', PATH).flush(workspace({ role }));
  await done;
  return context;
}

describe('WorkspaceStore', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it.each([
    ['owner', true, true],
    ['editor', false, false],
    ['viewer', false, false],
  ] as const)('derives what a %s may do', async (role, owner, manage) => {
    const { store } = await opened(role);
    expect(store.role()).toBe(role);
    expect(store.isOwner()).toBe(owner);
    expect(store.canRename()).toBe(owner);
    expect(store.canDelete()).toBe(owner);
    expect(store.canManageMembers()).toBe(manage);
  });

  it('does not load the same workspace twice but retries after an error', async () => {
    const { store, backend } = setup();
    expect(store.role()).toBeNull();
    const failed = store.load('research-lab');
    fail(expectCall(backend, 'GET', PATH), 'NOT_FOUND', 404);
    await failed;
    expect(store.status()).toBe('error');
    expect(store.error()?.reason).toBe('NOT_FOUND');

    const retried = store.load('research-lab');
    await settle();
    expectCall(backend, 'GET', PATH).flush(workspace());
    await retried;
    expect(store.status()).toBe('ready');

    await store.load('research-lab');
    backend.expectNone(() => true);
  });

  it('switches to another workspace and ignores the answer for the previous one', async () => {
    const { store, backend } = setup();
    const first = store.load('research-lab');
    const second = store.load('atlas');
    expectCall(backend, 'GET', '/workspaces/atlas/').flush(workspace({ slug: 'atlas' }));
    expectCall(backend, 'GET', PATH).flush(workspace());
    await Promise.all([first, second]);
    expect(store.workspace()?.slug).toBe('atlas');
  });

  it('refreshes quietly and shows a removal as not found', async () => {
    const { store, backend } = await opened();
    const refreshed = store.refresh();
    expect(store.status()).toBe('ready');
    expectCall(backend, 'GET', PATH).flush(workspace({ role: 'viewer' }));
    await refreshed;
    expect(store.role()).toBe('viewer');

    const gone = store.refresh();
    fail(expectCall(backend, 'GET', PATH), 'NOT_FOUND', 404);
    await gone;
    expect(store.status()).toBe('error');
    expect(store.workspace()).toBeNull();
  });

  it('does nothing without a workspace', async () => {
    const { store, backend } = setup();
    await store.refresh();
    expect(await store.rename('x')).toBeNull();
    store.setOwnRole('viewer');
    expect(store.workspace()).toBeNull();
    backend.expectNone(() => true);
  });

  it('records a new own role', async () => {
    const { store } = await opened();
    store.setOwnRole('editor');
    expect(store.role()).toBe('editor');
    expect(store.isOwner()).toBe(false);
  });

  it('renames and reports a rejected rename', async () => {
    const { store, backend } = await opened();
    const renamed = store.rename('Atlas');
    expect(store.renaming()).toBe(true);
    expect(await store.rename('Twice')).toBeNull();
    const request = expectCall(backend, 'PATCH', PATH);
    expect(request.request.body).toEqual({ name: 'Atlas' });
    request.flush(workspace({ name: 'Atlas' }));
    expect(await renamed).toBeNull();
    expect(store.workspace()?.name).toBe('Atlas');

    const forbidden = store.rename('Nope');
    fail(expectCall(backend, 'PATCH', PATH), 'FORBIDDEN', 403);
    expect((await forbidden)?.reason).toBe('FORBIDDEN');
    expect(store.renaming()).toBe(false);
  });

  it('deletes and reports a rejected delete', async () => {
    const { store, backend } = await opened();
    const denied = store.remove('research-lab');
    expect(await store.remove('research-lab')).toBeNull();
    fail(expectCall(backend, 'DELETE', PATH), 'FORBIDDEN', 403);
    expect((await denied)?.reason).toBe('FORBIDDEN');
    expect(store.deleting()).toBe(false);

    const removed = store.remove('research-lab');
    expectCall(backend, 'DELETE', PATH).flush(null, { status: 204, statusText: 'No Content' });
    expect(await removed).toBeNull();
  });

  it('keeps the open workspace when a rename of the previous one answers late', async () => {
    const { store, backend } = await opened();
    const renamed = store.rename('Atlas');
    const switched = store.load('beta');
    expectCall(backend, 'GET', '/workspaces/beta/').flush(
      workspace({ id: 'w-beta', slug: 'beta', name: 'Beta' }),
    );
    await switched;
    expect(store.renaming()).toBe(false);
    expectCall(backend, 'PATCH', PATH).flush(workspace({ name: 'Atlas' }));
    expect(await renamed).toBeNull();
    expect(store.workspace()?.slug).toBe('beta');
    expect(store.workspace()?.name).toBe('Beta');
  });

  it('keeps a rename when an older refresh answers after it', async () => {
    const { store, backend } = await opened();
    const refreshed = store.refresh();
    const renamed = store.rename('Atlas');
    expectCall(backend, 'PATCH', PATH).flush(workspace({ name: 'Atlas' }));
    await renamed;
    expectCall(backend, 'GET', PATH).flush(workspace({ name: 'Research Lab' }));
    await refreshed;
    expect(store.workspace()?.name).toBe('Atlas');
  });

  it('deletes the workspace it was asked to delete, not the one open now', async () => {
    const { store, backend } = await opened();
    const switched = store.load('beta');
    expectCall(backend, 'GET', '/workspaces/beta/').flush(
      workspace({ slug: 'beta', name: 'Beta' }),
    );
    await switched;
    const removed = store.remove('research-lab');
    expectCall(backend, 'DELETE', PATH).flush(null, { status: 204, statusText: 'No Content' });
    expect(await removed).toBeNull();
    expect(store.workspace()?.slug).toBe('beta');
  });

  it('reads the workspace once more when the session changed, then reports a repeat', async () => {
    const { store, backend } = setup();
    const get = vi.spyOn(TestBed.inject(WorkspacesApi), 'get');
    get.mockReturnValueOnce(throwError(superseded));
    const retried = store.load('research-lab');
    await settle();
    expectCall(backend, 'GET', PATH).flush(workspace());
    await retried;
    expect(store.status()).toBe('ready');

    get.mockReturnValueOnce(throwError(superseded)).mockReturnValueOnce(throwError(superseded));
    await store.load('beta');
    expect(store.error()?.reason).toBe('SESSION_CHANGED');
  });
});
