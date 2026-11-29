import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { fireEvent, render, screen } from '@testing-library/angular';

import type { MapSummary, Role } from '../../../../core/http/api-schema';
import { provideApiTesting, settle } from '../../../../core/testing/http-testing';
import { DialogService, ToastService } from '../../../../shared/ui';
import { WorkspaceStore } from '../../data/workspace.store';
import { mapSummary } from '../../../map-editor/testing/editor-fixtures';
import {
  API,
  FakeDialogs,
  FakeToasts,
  expectCall,
  fail,
  page,
  stubPopover,
  team,
  workspace,
} from '../../testing/workspace-testing';
import { NewMapDialog } from './new-map-dialog';
import { WorkspaceOverview } from './workspace-overview';

/** The value, or a test failure when it is missing. */
function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error('Expected a value.');
  }
  return value;
}

const WS = '/workspaces/research-lab/';
const MAPS = `${API}/workspaces/research-lab/maps/`;

let restorePopover: () => void;
beforeAll(() => {
  restorePopover = stubPopover();
});
afterAll(() => {
  restorePopover();
});

function map(id: string, title: string, nodes = 3): MapSummary {
  return { ...mapSummary(), id, title, node_count: nodes };
}

async function flush(fixture: { whenStable(): Promise<unknown> }): Promise<void> {
  await settle();
  await fixture.whenStable();
  await settle();
}

async function setup(role: Role = 'owner', maps: MapSummary[] | 'error' = [map('m1', 'Roadmap')]) {
  const dialogs = new FakeDialogs();
  const toasts = new FakeToasts();
  const view = await render(WorkspaceOverview, {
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
  backend.expectOne((request) => request.url === `${API}${WS}members/`).flush(page(team(role)));
  const list = backend.expectOne((request) => request.url === MAPS);
  if (maps === 'error') {
    fail(list, 'NOT_FOUND', 404);
  } else {
    list.flush(page(maps));
  }
  await flush(view.fixture);
  return { ...view, backend, dialogs, toasts };
}

describe('WorkspaceOverview maps', () => {
  it('lists maps with their size and links to the editor', async () => {
    await setup('owner', [map('m1', 'Roadmap', 1), map('m2', 'Hiring plan', 12)]);
    const link = screen.getByRole('link', { name: /Roadmap/u });
    expect(link.getAttribute('href')).toBe('/workspaces/research-lab/maps/m1');
    expect(link.textContent).toContain('1 node');
    expect(screen.getByRole('link', { name: /Hiring plan/u }).textContent).toContain('12 nodes');
    expect(screen.getByRole('button', { name: 'New map' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^Actions for / })).toHaveLength(2);
  });

  it('lets editors create but not archive, and viewers only read', async () => {
    await setup('editor');
    expect(screen.getByRole('button', { name: 'New map' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Actions for / })).toBeNull();
    TestBed.resetTestingModule();

    await setup('viewer', []);
    expect(screen.queryByRole('button', { name: /New map|Create the first map/u })).toBeNull();
    expect(screen.getByText(/owners and editors create here/u)).toBeTruthy();
  });

  it('invites the first map when the list is empty', async () => {
    const { dialogs, fixture } = await setup('owner', []);
    expect(screen.getByRole('heading', { name: 'No maps yet' })).toBeTruthy();
    dialogs.openResult = undefined;
    fireEvent.click(screen.getByRole('button', { name: 'Create the first map' }));
    await flush(fixture);
    expect(dialogs.opened[0]?.component).toBe(NewMapDialog);
    expect(dialogs.opened[0]?.data).toEqual({ slug: 'research-lab' });
  });

  it('opens a new map in the editor', async () => {
    const { dialogs, fixture } = await setup();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    dialogs.openResult = map('m-new', 'Fresh');
    fireEvent.click(screen.getByRole('button', { name: 'New map' }));
    await flush(fixture);
    expect(navigate).toHaveBeenCalledWith(['/workspaces', 'research-lab', 'maps', 'm-new']);
  });

  it('archives a map with an undo, and reports failures', async () => {
    const { fixture, backend, toasts } = await setup('owner', [
      map('m1', 'Roadmap'),
      map('m2', 'Hiring plan'),
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Roadmap' }));
    await fixture.whenStable();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive map' }));
    await flush(fixture);
    backend.expectOne(`${API}/maps/m1/archive/`).flush(map('m1', 'Roadmap'));
    await flush(fixture);
    expect(screen.queryByRole('link', { name: /Roadmap/u })).toBeNull();
    const toast = toasts.shown.at(-1);
    expect(toast?.message).toBe('Roadmap was archived.');

    toast?.action?.();
    await settle();
    fail(backend.expectOne(`${API}/maps/m1/unarchive/`), 'FORBIDDEN', 403);
    await flush(fixture);
    expect(toasts.shown.at(-1)?.tone).toBe('error');

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Hiring plan' }));
    await fixture.whenStable();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive map' }));
    await flush(fixture);
    fail(backend.expectOne(`${API}/maps/m2/archive/`), 'FORBIDDEN', 403);
    await flush(fixture);
    expect(toasts.shown.at(-1)?.tone).toBe('error');
    expect(screen.getByRole('link', { name: /Hiring plan/u })).toBeTruthy();
  });

  it('restores an archived map from the toast', async () => {
    const { fixture, backend, toasts } = await setup();
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Roadmap' }));
    await fixture.whenStable();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive map' }));
    await flush(fixture);
    backend.expectOne(`${API}/maps/m1/archive/`).flush(map('m1', 'Roadmap'));
    await flush(fixture);
    toasts.shown.at(-1)?.action?.();
    await settle();
    backend.expectOne(`${API}/maps/m1/unarchive/`).flush(map('m1', 'Roadmap'));
    await flush(fixture);
    expect(screen.getByRole('link', { name: /Roadmap/u })).toBeTruthy();
  });

  it('offers a retry when maps cannot be loaded, and pages on', async () => {
    const { fixture, backend } = await setup('owner', 'error');
    expect(screen.getByRole('alert').textContent).toContain('Maps could not be loaded.');

    fireEvent.click(present(screen.getAllByRole('button', { name: 'Try again' }).at(-1)));
    await settle();
    backend
      .expectOne((request) => request.url === MAPS)
      .flush(page([map('m1', 'Roadmap')], 'next-1'));
    await flush(fixture);

    fireEvent.click(screen.getByRole('button', { name: 'Show more maps' }));
    await settle();
    backend.expectOne((request) => request.url === MAPS).flush(page([map('m2', 'Later')]));
    await flush(fixture);
    expect(screen.getByRole('link', { name: /Later/u })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show more maps' })).toBeNull();
  });
});
