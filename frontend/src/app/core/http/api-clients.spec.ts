import { HttpTestingController, type TestRequest } from '@angular/common/http/testing';
import { ApplicationRef, Injector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { type Observable, firstValueFrom } from 'rxjs';

import { AuthStore } from '../auth/auth.store';
import { TEST_USER, signIn } from '../testing/auth-fixtures';
import { provideApiTesting } from '../testing/http-testing';
import type { Invitation, Member, Workspace } from './api-schema';
import { AuthApi } from './auth-api';
import { InvitationsApi } from './invitations-api';
import { MembersApi } from './members-api';
import { WorkspacesApi } from './workspaces-api';

const workspace: Workspace = {
  id: 'w-1',
  slug: 'team',
  name: 'Team',
  plan: 'free',
  role: 'owner',
  created_at: '2026-11-01T10:00:00Z',
  created_by: TEST_USER.id,
};

const member: Member = {
  user_id: 'u-2',
  email: 'grace@example.com',
  display_name: 'Grace',
  avatar_url: null,
  invited_by: TEST_USER.id,
  joined_at: '2026-11-02T10:00:00Z',
  role: 'editor',
};

const invitation: Invitation = {
  id: 'i-1',
  email: 'linus@example.com',
  role: 'viewer',
  invited_by: TEST_USER.id,
  created_at: '2026-11-03T10:00:00Z',
  expires_at: '2026-11-10T10:00:00Z',
};

function setup() {
  TestBed.configureTestingModule({ providers: provideApiTesting() });
  return TestBed.inject(HttpTestingController);
}

interface Expectation {
  readonly method: string;
  readonly url: string;
  readonly body?: unknown;
  readonly response?: unknown;
  readonly status?: number;
  readonly bearer?: boolean;
  readonly csrf?: boolean;
}

async function check<T>(
  backend: HttpTestingController,
  call: Observable<T>,
  expected: Expectation,
): Promise<{ value: T; request: TestRequest }> {
  const result = firstValueFrom(call);
  const request = backend.expectOne(
    (candidate) => candidate.method === expected.method && candidate.urlWithParams === expected.url,
  );
  if (expected.body !== undefined) {
    expect(request.request.body).toEqual(expected.body);
  }
  expect(request.request.headers.has('Authorization')).toBe(expected.bearer ?? true);
  expect(request.request.headers.get('X-Lattice-CSRF')).toBe(expected.csrf === true ? '1' : null);
  request.flush(expected.response ?? null, { status: expected.status ?? 200, statusText: 'OK' });
  return { value: await result, request };
}

describe('API clients', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('AuthApi calls each auth endpoint with the right method, body and headers', async () => {
    const backend = setup();
    const api = TestBed.inject(AuthApi);
    await signIn(TestBed.inject(AuthStore), backend);
    const token = { access: 'a', access_expires_at: '2026-11-26T12:15:00Z' };

    await check(backend, api.refresh(), {
      method: 'POST',
      url: '/api/v1/auth/refresh/',
      response: token,
      bearer: false,
      csrf: true,
    });
    const logout = await check(backend, api.logout(), {
      method: 'POST',
      url: '/api/v1/auth/logout/',
      status: 204,
      bearer: false,
      csrf: true,
    });
    expect(logout.value).toBeUndefined();
    await check(backend, api.register({ email: 'a@b.c', display_name: 'A', password: 'p' }), {
      method: 'POST',
      url: '/api/v1/auth/register/',
      body: { email: 'a@b.c', display_name: 'A', password: 'p' },
      response: { detail: 'ok' },
      status: 202,
      bearer: false,
    });
    await check(backend, api.verifyEmail({ token: 't' }), {
      method: 'POST',
      url: '/api/v1/auth/verify-email/',
      body: { token: 't' },
      response: TEST_USER,
      bearer: false,
    });
    await check(backend, api.resendVerification(), {
      method: 'POST',
      url: '/api/v1/auth/verify-email/resend/',
      response: { detail: 'ok' },
      status: 202,
    });
    const me = await check(backend, api.me(), {
      method: 'GET',
      url: '/api/v1/auth/me/',
      response: TEST_USER,
    });
    expect(me.value).toEqual(TEST_USER);
    await check(backend, api.updateMe({ display_name: 'B' }), {
      method: 'PATCH',
      url: '/api/v1/auth/me/',
      body: { display_name: 'B' },
      response: TEST_USER,
    });
    await check(backend, api.requestPasswordReset({ email: 'a@b.c' }), {
      method: 'POST',
      url: '/api/v1/auth/password-reset/request/',
      body: { email: 'a@b.c' },
      response: { detail: 'ok' },
      status: 202,
      bearer: false,
    });
    await check(backend, api.confirmPasswordReset({ token: 't', new_password: 'n' }), {
      method: 'POST',
      url: '/api/v1/auth/password-reset/confirm/',
      body: { token: 't', new_password: 'n' },
      status: 204,
      bearer: false,
    });
    await check(backend, api.changePassword({ current_password: 'o', new_password: 'n' }), {
      method: 'POST',
      url: '/api/v1/auth/password/change/',
      body: { current_password: 'o', new_password: 'n' },
      response: token,
    });
  });

  it('WorkspacesApi covers list, pages, read, create, rename and delete', async () => {
    const backend = setup();
    const api = TestBed.inject(WorkspacesApi);
    await signIn(TestBed.inject(AuthStore), backend);

    await check(backend, api.list({ ordering: '-name', page_size: 20 }), {
      method: 'GET',
      url: '/api/v1/workspaces/?ordering=-name&page_size=20',
      response: { next: null, previous: null, results: [workspace] },
    });
    await check(backend, api.get('team'), {
      method: 'GET',
      url: '/api/v1/workspaces/team/',
      response: workspace,
    });
    await check(backend, api.create({ name: 'Team' }), {
      method: 'POST',
      url: '/api/v1/workspaces/',
      body: { name: 'Team' },
      response: workspace,
      status: 201,
    });
    await check(backend, api.rename('team', { name: 'Crew' }), {
      method: 'PATCH',
      url: '/api/v1/workspaces/team/',
      body: { name: 'Crew' },
      response: workspace,
    });
    await check(backend, api.delete('team'), {
      method: 'DELETE',
      url: '/api/v1/workspaces/team/',
      status: 204,
    });

    const pager = api.pager({ ordering: 'name' });
    const first = pager.loadMore();
    backend.expectOne('/api/v1/workspaces/?ordering=name').flush({
      next: 'http://backend:8000/api/v1/workspaces/?cursor=c2&ordering=name',
      previous: null,
      results: [workspace],
    });
    await first;
    const second = pager.loadMore();
    backend
      .expectOne('/api/v1/workspaces/?ordering=name&cursor=c2')
      .flush({ next: null, previous: null, results: [{ ...workspace, id: 'w-2', slug: 'crew' }] });
    await second;
    expect(pager.items().map((item) => item.slug)).toEqual(['team', 'crew']);
  });

  it('WorkspacesApi exposes a workspace as an httpResource that follows the slug', async () => {
    const backend = setup();
    const api = TestBed.inject(WorkspacesApi);
    await signIn(TestBed.inject(AuthStore), backend);
    const injector = TestBed.inject(Injector);
    const current = signal<string | undefined>(undefined);

    const resource = api.resource(() => current(), injector);
    TestBed.inject(ApplicationRef).tick();
    backend.expectNone('/api/v1/workspaces/team/');

    current.set('team');
    TestBed.inject(ApplicationRef).tick();
    const request = backend.expectOne('/api/v1/workspaces/team/');
    expect(request.request.headers.get('Authorization')).toBe('Bearer token-1');
    request.flush(workspace);
    await TestBed.inject(ApplicationRef).whenStable();
    expect(resource.value()).toEqual(workspace);

    const fromContext = TestBed.runInInjectionContext(() => api.resource(() => undefined));
    expect(fromContext.value()).toBeUndefined();
  });

  it('AuthApi exposes the signed-in user as an httpResource', async () => {
    const backend = setup();
    const api = TestBed.inject(AuthApi);
    await signIn(TestBed.inject(AuthStore), backend);

    const resource = TestBed.runInInjectionContext(() => api.meResource());
    const withInjector = api.meResource(TestBed.inject(Injector));
    TestBed.inject(ApplicationRef).tick();
    for (const request of backend.match('/api/v1/auth/me/')) {
      request.flush(TEST_USER);
    }
    await TestBed.inject(ApplicationRef).whenStable();

    expect(resource.value()).toEqual(TEST_USER);
    expect(withInjector.value()).toEqual(TEST_USER);
  });

  it('MembersApi covers list, pages, role change, ownership transfer and removal', async () => {
    const backend = setup();
    const api = TestBed.inject(MembersApi);
    await signIn(TestBed.inject(AuthStore), backend);

    await check(backend, api.list('team'), {
      method: 'GET',
      url: '/api/v1/workspaces/team/members/',
      response: { next: null, previous: null, results: [member] },
    });
    await check(backend, api.updateRole('team', 'u-2', { role: 'viewer' }), {
      method: 'PATCH',
      url: '/api/v1/workspaces/team/members/u-2/',
      body: { role: 'viewer' },
      response: { ...member, role: 'viewer' },
    });
    const transferred = await check(
      backend,
      api.transferOwnership('team', { user_id: 'u-2', own_role: 'viewer' }),
      {
        method: 'POST',
        url: '/api/v1/workspaces/team/ownership-transfer/',
        body: { user_id: 'u-2', own_role: 'viewer' },
        response: {
          owner: { ...member, role: 'owner' },
          previous_owner: { ...member, user_id: TEST_USER.id, role: 'viewer' },
        },
      },
    );
    expect(transferred.value.owner.role).toBe('owner');
    expect(transferred.value.previous_owner.role).toBe('viewer');
    await check(backend, api.remove('team', 'u-2'), {
      method: 'DELETE',
      url: '/api/v1/workspaces/team/members/u-2/',
      status: 204,
    });

    const pager = api.pager('team');
    const first = pager.loadMore();
    backend.expectOne('/api/v1/workspaces/team/members/').flush({
      next: '/api/v1/workspaces/team/members/?cursor=m2',
      previous: null,
      results: [member],
    });
    await first;
    const second = pager.loadMore();
    backend
      .expectOne('/api/v1/workspaces/team/members/?cursor=m2')
      .flush({ next: null, previous: null, results: [] });
    await second;
    expect(pager.hasMore()).toBe(false);
  });

  it('InvitationsApi covers list, pages, invite, revoke and accept', async () => {
    const backend = setup();
    const api = TestBed.inject(InvitationsApi);
    await signIn(TestBed.inject(AuthStore), backend);

    await check(backend, api.list('team', { ordering: 'expires_at' }), {
      method: 'GET',
      url: '/api/v1/workspaces/team/invitations/?ordering=expires_at',
      response: { next: null, previous: null, results: [invitation] },
    });
    await check(backend, api.create('team', { email: 'linus@example.com', role: 'viewer' }), {
      method: 'POST',
      url: '/api/v1/workspaces/team/invitations/',
      body: { email: 'linus@example.com', role: 'viewer' },
      response: invitation,
      status: 201,
    });
    await check(backend, api.revoke('team', 'i-1'), {
      method: 'DELETE',
      url: '/api/v1/workspaces/team/invitations/i-1/',
      status: 204,
    });
    const accepted = await check(backend, api.accept({ token: 'secret' }), {
      method: 'POST',
      url: '/api/v1/invitations/accept/',
      body: { token: 'secret' },
      response: workspace,
      status: 201,
    });
    expect(accepted.value).toEqual(workspace);

    const pager = api.pager('team');
    const first = pager.loadMore();
    backend.expectOne('/api/v1/workspaces/team/invitations/').flush({
      next: '/api/v1/workspaces/team/invitations/?cursor=i2',
      previous: null,
      results: [invitation],
    });
    await first;
    const second = pager.loadMore();
    backend
      .expectOne('/api/v1/workspaces/team/invitations/?cursor=i2')
      .flush({ next: null, previous: null, results: [] });
    await second;
    expect(pager.items()).toEqual([invitation]);
  });
  it('rejects malformed responses from every client as UNEXPECTED_RESPONSE', async () => {
    const backend = setup();
    await signIn(TestBed.inject(AuthStore), backend);
    const workspaces = TestBed.inject(WorkspacesApi);
    const members = TestBed.inject(MembersApi);
    const invitations = TestBed.inject(InvitationsApi);
    const auth = TestBed.inject(AuthApi);

    const cases: [Observable<unknown>, string, string, Parameters<TestRequest['flush']>[0]][] = [
      [workspaces.list(), 'GET', '/api/v1/workspaces/', { results: 'nope' }],
      [workspaces.get('team'), 'GET', '/api/v1/workspaces/team/', { ...workspace, role: 'admin' }],
      [workspaces.create({ name: 'x' }), 'POST', '/api/v1/workspaces/', null],
      [workspaces.rename('team', { name: 'x' }), 'PATCH', '/api/v1/workspaces/team/', {}],
      [
        members.list('team'),
        'GET',
        '/api/v1/workspaces/team/members/',
        { next: null, previous: null, results: [{}] },
      ],
      [
        members.updateRole('team', 'u-2', { role: 'viewer' }),
        'PATCH',
        '/api/v1/workspaces/team/members/u-2/',
        { ...member, role: 'boss' },
      ],
      [
        members.transferOwnership('team', { user_id: 'u-2', own_role: 'editor' }),
        'POST',
        '/api/v1/workspaces/team/ownership-transfer/',
        { owner: member },
      ],
      [invitations.list('team'), 'GET', '/api/v1/workspaces/team/invitations/', []],
      [
        invitations.create('team', { email: 'a@b.c', role: 'viewer' }),
        'POST',
        '/api/v1/workspaces/team/invitations/',
        { id: 1 },
      ],
      [invitations.accept({ token: 't' }), 'POST', '/api/v1/invitations/accept/', { slug: 3 }],
      [auth.me(), 'GET', '/api/v1/auth/me/', { id: null }],
      [
        auth.register({ email: 'a@b.c', display_name: 'A', password: 'p' }),
        'POST',
        '/api/v1/auth/register/',
        'ok',
      ],
      [auth.resendVerification(), 'POST', '/api/v1/auth/verify-email/resend/', {}],
      [
        auth.requestPasswordReset({ email: 'a@b.c' }),
        'POST',
        '/api/v1/auth/password-reset/request/',
        { detail: 1 },
      ],
    ];
    for (const [call, method, url, body] of cases) {
      const result = firstValueFrom(call).catch((caught: unknown) => caught);
      backend
        .expectOne((candidate) => candidate.method === method && candidate.url === url)
        .flush(body);
      await expect(result).resolves.toMatchObject({ reason: 'UNEXPECTED_RESPONSE' });
    }
  });

  it('exposes a malformed resource response as an ApiError', async () => {
    const backend = setup();
    await signIn(TestBed.inject(AuthStore), backend);
    const injector = TestBed.inject(Injector);

    const workspaceRef = TestBed.inject(WorkspacesApi).resource(() => 'team', injector);
    const meRef = TestBed.inject(AuthApi).meResource(injector);
    TestBed.inject(ApplicationRef).tick();
    backend.expectOne('/api/v1/workspaces/team/').flush({ slug: 'team' });
    backend.expectOne('/api/v1/auth/me/').flush({ id: 'u' });
    await TestBed.inject(ApplicationRef).whenStable();

    expect(workspaceRef.error()).toMatchObject({ reason: 'UNEXPECTED_RESPONSE' });
    expect(meRef.error()).toMatchObject({ reason: 'UNEXPECTED_RESPONSE' });
  });
});
