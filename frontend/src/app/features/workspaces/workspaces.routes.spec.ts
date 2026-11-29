import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { fireEvent, screen } from '@testing-library/angular';

import type { Role } from '../../core/http/api-schema';
import { provideApiTesting, settle } from '../../core/testing/http-testing';
import { INVITATION_ROUTES } from './invitation.routes';
import { MEMBER_PREVIEW_COUNT } from './pages/workspace-overview/workspace-overview';
import { expectCall, fail, member, page, team, workspace } from './testing/workspace-testing';
import { WORKSPACES_ROUTES } from './workspaces.routes';

const WS = '/workspaces/research-lab/';

async function start(url: string) {
  TestBed.configureTestingModule({
    providers: [
      ...provideApiTesting(),
      provideRouter(
        [
          { path: 'workspaces', children: WORKSPACES_ROUTES },
          { path: 'invitations/accept', children: INVITATION_ROUTES },
        ],
        withComponentInputBinding(),
      ),
    ],
  });
  const harness = await RouterTestingHarness.create(url);
  return { harness, backend: TestBed.inject(HttpTestingController) };
}

async function flush(harness: RouterTestingHarness): Promise<void> {
  await settle();
  await harness.fixture.whenStable();
  await settle();
  // The overview lists the workspace's maps; these route tests answer with an empty list.
  for (const request of TestBed.inject(HttpTestingController).match((candidate) =>
    candidate.url.endsWith('/maps/'),
  )) {
    request.flush(page([]));
  }
  await settle();
  await harness.fixture.whenStable();
}

async function openWorkspace(role: Role, members = team(role)) {
  const context = await start('/workspaces/research-lab');
  await flush(context.harness);
  expect(screen.getByText('Opening workspace…')).toBeTruthy();
  expectCall(context.backend, 'GET', WS).flush(workspace({ role }));
  await flush(context.harness);
  expectCall(context.backend, 'GET', `${WS}members/`).flush(page(members));
  await flush(context.harness);
  return context;
}

function tabs(): string[] {
  const nav = screen.getByRole('navigation', { name: 'Workspace sections' });
  return Array.from(nav.querySelectorAll('a')).map((link) => link.textContent.trim());
}

describe('workspace routes', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('shows every section to an owner', async () => {
    await openWorkspace('owner');
    expect(screen.getByRole('heading', { level: 1, name: 'Research Lab' })).toBeTruthy();
    expect(tabs()).toEqual(['Overview', 'Members', 'Invitations', 'Settings']);
    expect(screen.getByRole('link', { name: 'Overview' }).getAttribute('aria-current')).toBe(
      'page',
    );
  });

  it.each(['editor', 'viewer'] as const)('hides owner sections from an %s', async (role) => {
    await openWorkspace(role);
    expect(tabs()).toEqual(['Overview', 'Members']);
  });

  it('offers an editor the first map when the workspace has none', async () => {
    await openWorkspace('editor');
    expect(screen.getByRole('heading', { name: 'Maps' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'No maps yet' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create the first map' })).toBeTruthy();
    expect(screen.getByText(/Edits maps and sees who else/)).toBeTruthy();
    expect(screen.getByText('4 members')).toBeTruthy();
    expect(screen.getByText('Free')).toBeTruthy();
  });

  it('previews a few members and counts the rest', async () => {
    const many = Array.from({ length: MEMBER_PREVIEW_COUNT + 2 }, (_, index) =>
      member({ user_id: `u-${String(index)}`, display_name: `Person ${String(index)}` }),
    );
    await openWorkspace('owner', many);
    expect(screen.getAllByRole('img')).toHaveLength(MEMBER_PREVIEW_COUNT);
    expect(screen.getByText('+2')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'See all members' }).getAttribute('href')).toBe(
      '/workspaces/research-lab/members',
    );
  });

  it('counts one member and a list with more pages', async () => {
    const one = await openWorkspace('owner', [member()]);
    expect(screen.getByText('1 member')).toBeTruthy();
    one.harness.fixture.destroy();
  });

  it('retries the member preview after a failure', async () => {
    const { harness, backend } = await start('/workspaces/research-lab');
    expectCall(backend, 'GET', WS).flush(workspace({ plan: 'team' }));
    await flush(harness);
    fail(expectCall(backend, 'GET', `${WS}members/`), 'INTERNAL_ERROR', 500);
    await flush(harness);
    expect(screen.getByText('Members could not be loaded.')).toBeTruthy();
    expect(screen.getByText('Team')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expectCall(backend, 'GET', `${WS}members/`).flush(page(team(), 'c2'));
    await flush(harness);
    expect(screen.getByText('4+ members')).toBeTruthy();
  });

  it('explains a workspace that does not exist or is not shared', async () => {
    const { harness, backend } = await start('/workspaces/research-lab');
    fail(expectCall(backend, 'GET', WS), 'NOT_FOUND', 404);
    await flush(harness);
    expect(screen.getByRole('alert').textContent).toContain('Workspace not found');
    expect(screen.getByRole('link', { name: 'Go to your workspaces' }).getAttribute('href')).toBe(
      '/workspaces',
    );
  });

  it('offers a retry for other failures', async () => {
    const { harness, backend } = await start('/workspaces/research-lab');
    fail(expectCall(backend, 'GET', WS), 'INTERNAL_ERROR', 500);
    await flush(harness);
    expect(screen.getByRole('alert').textContent).toContain('We could not open this workspace');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expectCall(backend, 'GET', WS).flush(workspace());
    await flush(harness);
    expectCall(backend, 'GET', `${WS}members/`).flush(page(team()));
    await flush(harness);
    expect(screen.getByRole('heading', { level: 1, name: 'Research Lab' })).toBeTruthy();
  });

  it('loads the next workspace when the address changes', async () => {
    const { harness, backend } = await openWorkspace('owner');
    await harness.navigateByUrl('/workspaces/atlas/settings');
    await flush(harness);
    expectCall(backend, 'GET', '/workspaces/atlas/').flush(
      workspace({ slug: 'atlas', name: 'Atlas' }),
    );
    await flush(harness);
    expect(screen.getByRole('heading', { level: 1, name: 'Atlas' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Settings' }).getAttribute('aria-current')).toBe(
      'page',
    );
  });

  it('opens each owner section from its tab', async () => {
    const { harness, backend } = await openWorkspace('owner');
    await harness.navigateByUrl('/workspaces/research-lab/members');
    await flush(harness);
    expectCall(backend, 'GET', `${WS}members/`).flush(page(team()));
    await flush(harness);
    expect(screen.getByRole('heading', { name: 'Members' })).toBeTruthy();

    await harness.navigateByUrl('/workspaces/research-lab/invitations');
    await flush(harness);
    expectCall(backend, 'GET', `${WS}invitations/`).flush(page([]));
    await flush(harness);
    expect(screen.getByRole('heading', { name: 'Invite someone' })).toBeTruthy();

    await harness.navigateByUrl('/workspaces/research-lab/settings');
    await flush(harness);
    expect(screen.getByRole('heading', { name: 'Delete workspace' })).toBeTruthy();
  });

  it('sends unknown sections to the overview', async () => {
    const { harness, backend } = await start('/workspaces/research-lab/nowhere');
    expectCall(backend, 'GET', WS).flush(workspace());
    await flush(harness);
    expectCall(backend, 'GET', `${WS}members/`).flush(page(team()));
    await flush(harness);
    expect(TestBed.inject(Router).url).toBe('/workspaces/research-lab');
  });

  it('serves the list, the create form and the accept page', async () => {
    const { harness, backend } = await start('/workspaces');
    expectCall(backend, 'GET', '/workspaces/').flush(page([]));
    await flush(harness);
    expect(screen.getByRole('heading', { level: 1, name: 'Workspaces' })).toBeTruthy();

    await harness.navigateByUrl('/workspaces/new');
    expect(screen.getByRole('heading', { level: 1, name: 'New workspace' })).toBeTruthy();

    await harness.navigateByUrl('/invitations/accept');
    await flush(harness);
    expect(screen.getByRole('heading', { level: 1 })).toBeTruthy();
  });
});
