import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Title } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { fireEvent, render, screen } from '@testing-library/angular';

import { TEST_USER, problemBody } from '../../../core/testing/auth-fixtures';
import { FakeWebSocketServer, ManualClock } from '../../../core/testing/fake-websocket';
import { expectRequest, provideApiTesting, settle } from '../../../core/testing/http-testing';
import { SOCKET_CLOCK, WEB_SOCKET_FACTORY } from '../../../core/ws/map-socket-env';
import { ToastService } from '../../../shared/ui';
import { FakeToasts, stubPopover } from '../../workspaces/testing/workspace-testing';
import { FRAME_SCHEDULER } from '../canvas/map-canvas';
import type { MapSnapshot } from '../model/map-model';
import { A, B, C, MAP_ID, ROOT, snapshot } from '../store/testing/store-fixtures';
import { mapSummary } from '../testing/editor-fixtures';
import { MapEditorPage, THEME_OPTIONS } from './map-editor-page';

/** The value, or a test failure when it is missing. */
function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error('Expected a value.');
  }
  return value;
}

const API = '/api/v1';
const GRACE = '01900000-0000-7000-8000-0000000000e2';
const OWN_CONNECTION = '01900000-0000-7000-8000-0000000000f1';
const GRACE_CONNECTION = '01900000-0000-7000-8000-0000000000f2';

let restorePopover: () => void;
beforeAll(() => {
  restorePopover = stubPopover();
});
afterAll(() => {
  restorePopover();
});

interface Options {
  readonly summary?: object | null;
  readonly summaryStatus?: number;
  readonly snapshot?: MapSnapshot;
  readonly collapsed?: string[];
  readonly role?: 'owner' | 'editor' | 'viewer';
  readonly skipOpen?: boolean;
  /** Close the socket with this code right after it opened, before hello. */
  readonly closeBeforeHello?: number;
  readonly snapshotFails?: boolean;
}

async function setup(options: Options = {}) {
  const server = new FakeWebSocketServer();
  const toasts = new FakeToasts();
  const view = await render(MapEditorPage, {
    inputs: { slug: 'research-lab', mapId: MAP_ID },
    providers: [
      ...provideApiTesting(),
      provideRouter([]),
      { provide: WEB_SOCKET_FACTORY, useValue: server.factory },
      { provide: SOCKET_CLOCK, useValue: new ManualClock() },
      { provide: ToastService, useValue: toasts },
      {
        provide: FRAME_SCHEDULER,
        useValue: {
          request: (callback: () => void) => {
            callback();
            return 1;
          },
          cancel: () => undefined,
        },
      },
    ],
  });
  const backend = TestBed.inject(HttpTestingController);
  const page = view.fixture.componentInstance;

  const summary = await expectRequest(backend, `${API}/maps/${MAP_ID}/`);
  if (options.summaryStatus === undefined) {
    summary.flush({
      ...mapSummary(),
      id: MAP_ID,
      title: 'Launch plan',
      ...(options.summary ?? {}),
    });
  } else {
    const reason = options.summaryStatus === 404 ? 'NOT_FOUND' : 'INTERNAL_ERROR';
    summary.flush(problemBody(reason, options.summaryStatus), {
      status: options.summaryStatus,
      statusText: reason,
    });
  }
  backend
    .expectOne((request) => request.url === `${API}/workspaces/research-lab/members/`)
    .flush({
      next: null,
      previous: null,
      results: [
        {
          user_id: GRACE,
          display_name: 'Grace Hopper',
          email: 'grace@example.com',
          role: 'editor',
          joined_at: '2026-11-01T10:00:00Z',
          avatar_url: null,
          invited_by: null,
        },
      ],
    });
  await settle();

  if (options.skipOpen !== true) {
    (await expectRequest(backend, `${API}/realtime/tickets/`)).flush({
      ticket: 'A'.repeat(43),
      expires_in: 30,
    });
    await settle();
    backend
      .expectOne(`${API}/maps/${MAP_ID}/view-state/`)
      .flush({ collapsed: options.collapsed ?? [] });
    for (let round = 0; round < 20 && server.sockets.length === 0; round += 1) {
      await settle();
    }
    server.last.open();
    if (options.closeBeforeHello !== undefined) {
      server.last.serverClose(options.closeBeforeHello);
      await settle();
      await view.fixture.whenStable();
      return { ...view, page, backend, server, toasts };
    }
    server.last.receive({
      type: 'hello',
      connection_id: OWN_CONNECTION,
      role: options.role ?? 'owner',
      version: 5,
      presence: [
        { connection_id: OWN_CONNECTION, user_id: TEST_USER.id, state: {} },
        {
          connection_id: GRACE_CONNECTION,
          user_id: GRACE,
          state: { selection: [A], cursor: { x: 4, y: 8 } },
        },
      ],
    });
    await settle();
    const snapshotRequest = await expectRequest(backend, `${API}/maps/${MAP_ID}/snapshot/`);
    if (options.snapshotFails === true) {
      snapshotRequest.flush(problemBody('NOT_FOUND', 404), {
        status: 404,
        statusText: 'Not Found',
      });
      await settle();
      await view.fixture.whenStable();
      return { ...view, page, backend, server, toasts };
    }
    snapshotRequest.flush(options.snapshot ?? snapshot(5));
    await settle();
    // Undo history is rebuilt from the newest operations after each snapshot.
    for (const request of backend.match((r) => r.url === `${API}/maps/${MAP_ID}/operations/`)) {
      request.flush({ next: null, results: [] });
    }
    await settle();
    await view.fixture.whenStable();
  }
  return { ...view, page, backend, server, toasts };
}

function sent(server: FakeWebSocketServer): { type: string; kind?: string; payload?: unknown }[] {
  return server.last.sentMessages as { type: string; kind?: string; payload?: unknown }[];
}

function nodeBox(container: Element, id: string): Element {
  const box = container.querySelector(`[data-node-id="${id}"] .box`);
  if (box === null) throw new Error(`node ${id} not rendered`);
  return box;
}

describe('MapEditorPage', () => {
  it('shows the map with its title, sync state, people and cursors', async () => {
    const { container, page } = await setup();

    expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('Launch plan');
    expect(TestBed.inject(Title).getTitle()).toBe('Launch plan – Lattice');
    expect(screen.getByRole('status').textContent).toContain('All changes saved');
    expect(page.phase()).toBe('ready');
    expect(container.querySelectorAll('.node')).toHaveLength(4);
    expect(container.querySelectorAll('.link')).toHaveLength(1);
    expect(screen.getByRole('list', { name: '1 other person on this map' })).toBeTruthy();
    expect(container.querySelector('.cursor-name')?.textContent).toBe('Grace Hopper');
    expect(container.querySelectorAll('.mark')).toHaveLength(1);
    expect(page.svgElement()).toBeInstanceOf(SVGSVGElement);
    expect(screen.getByRole('link', { name: 'Back to the workspace' }).getAttribute('href')).toBe(
      '/workspaces/research-lab',
    );
  });

  it('selects nodes, clears the selection and shares it as presence', async () => {
    const { container, fixture } = await setup();

    fireEvent.click(nodeBox(container, B));
    await fixture.whenStable();
    expect(container.querySelector(`[data-node-id="${B}"]`)?.classList).toContain('is-selected');
    fireEvent.click(nodeBox(container, C), { metaKey: true });
    await fixture.whenStable();
    expect(container.querySelectorAll('.node.is-selected')).toHaveLength(2);

    fireEvent.click(present(container.querySelector('svg.surface')));
    await fixture.whenStable();
    expect(container.querySelectorAll('.node.is-selected')).toHaveLength(0);
  });

  it('switches layout and theme through map settings operations', async () => {
    const { fixture, server, page } = await setup();
    expect(page.layout()).toBe('horizontal');

    fireEvent.click(screen.getByRole('button', { name: 'Radial layout' }));
    await settle();
    expect(sent(server).at(-1)).toMatchObject({
      type: 'op.submit',
      kind: 'map.update_settings',
      payload: { settings_patch: { layout: 'radial' } },
    });
    await fixture.whenStable();
    expect(page.layout()).toBe('radial');
    const count = sent(server).length;
    fireEvent.click(screen.getByRole('button', { name: 'Radial layout' }));
    expect(sent(server)).toHaveLength(count);

    const setTheme = (value: string | undefined): void => {
      (page as unknown as { setTheme(value: string | undefined): void }).setTheme(value);
    };
    setTheme('cobalt');
    await settle();
    await fixture.whenStable();
    expect(page.theme()).toBe('cobalt');
    setTheme('cobalt');
    setTheme('not-a-theme');
    setTheme('default');
    await settle();
    await fixture.whenStable();
    expect(page.theme()).toBeNull();
    setTheme('default');
    expect(THEME_OPTIONS).toHaveLength(9);
    expect(screen.getByRole('button', { name: 'Map colour: Viridian (default)' })).toBeTruthy();
  });

  it('folds a branch for this user only and reports a failed fold', async () => {
    const { container, fixture, backend, toasts } = await setup();

    fireEvent.click(present(container.querySelector(`[data-toggle-id="${ROOT}"]`)));
    await settle();
    const put = backend.expectOne(`${API}/maps/${MAP_ID}/view-state/nodes/${ROOT}/`);
    expect(put.request.method).toBe('PUT');
    put.flush(problemBody('NODE_DELETED', 409), { status: 409, statusText: 'Conflict' });
    await settle();
    await fixture.whenStable();
    expect(toasts.messages()).toContain('That branch could not be folded or unfolded. Try again.');
  });

  it('jumps to a node inside a collapsed branch', async () => {
    const { page, fixture, backend, container } = await setup({ collapsed: [A] });
    expect(container.querySelector(`[data-node-id="${C}"]`)).toBeNull();

    const jumped = page.jumpTo(C);
    await settle();
    await fixture.whenStable();
    await expect(jumped).resolves.toBe(true);
    const remove = backend.expectOne(`${API}/maps/${MAP_ID}/view-state/nodes/${A}/`);
    expect(remove.request.method).toBe('DELETE');
    remove.flush(null, { status: 204, statusText: 'No Content' });
    expect(container.querySelector(`[data-node-id="${C}"]`)?.classList).toContain('is-selected');
    await expect(page.jumpTo('missing')).resolves.toBe(false);

    page.highlight.set(new Set([B]));
    await fixture.whenStable();
    expect(container.querySelector(`[data-node-id="${B}"] .halo`)).not.toBeNull();
  });

  it('zooms and fits from the zoom controls', async () => {
    const { page } = await setup();
    const canvas = page.canvas();
    if (canvas === undefined) throw new Error('no canvas');

    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(canvas.viewport().k).toBeCloseTo(1.25);
    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
    expect(canvas.viewport().k).toBeCloseTo(1);
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    fireEvent.click(screen.getByRole('button', { name: /^Zoom 125%/u }));
    expect(canvas.viewport().k).toBeCloseTo(1);
    fireEvent.click(screen.getByRole('button', { name: 'Fit the map to the screen' }));
  });

  it('shares the pointer position', async () => {
    const { container, server } = await setup();
    const svg = present(container.querySelector('svg.surface'));
    fireEvent.pointerMove(svg, { clientX: 10.4, clientY: 20.6, pointerType: 'mouse' });
    fireEvent.pointerLeave(svg, { pointerType: 'mouse' });
    await settle();
    expect(sent(server).some((message) => message.type === 'presence.update')).toBe(true);
  });

  it('shows a banner while reconnecting and while offline', async () => {
    const { server, fixture } = await setup();

    server.last.serverClose(1006);
    await settle();
    await fixture.whenStable();
    expect(screen.getByText(/Reconnecting/u)).toBeTruthy();

    window.dispatchEvent(new Event('offline'));
    await fixture.whenStable();
    expect(screen.getByText(/You are offline/u)).toBeTruthy();
    window.dispatchEvent(new Event('online'));
    await fixture.whenStable();
    expect(screen.queryByText(/You are offline/u)).toBeNull();
  });

  it('is read-only for viewers', async () => {
    await setup({ role: 'viewer' });
    expect(screen.getByRole('status').textContent).toContain('View only');
    expect(screen.getByRole('button', { name: 'Radial layout' }).hasAttribute('disabled')).toBe(
      true,
    );
  });

  it('says when the map does not exist', async () => {
    const { page, fixture } = await setup({ summaryStatus: 404, skipOpen: true });
    await fixture.whenStable();
    expect(page.phase()).toBe('missing');
    expect(screen.getByRole('heading', { name: 'Map not found' })).toBeTruthy();
  });

  it('says when the map is archived', async () => {
    const { fixture } = await setup({
      summary: { archived_at: '2026-11-20T10:00:00Z' },
      skipOpen: true,
    });
    await fixture.whenStable();
    expect(screen.getByRole('heading', { name: 'This map is archived' })).toBeTruthy();
  });

  it('offers a retry when the map details cannot be read', async () => {
    const { fixture, backend } = await setup({ summaryStatus: 500, skipOpen: true });
    await settle();
    await fixture.whenStable();
    // Retries of the failed read are answered with the same error.
    for (const request of backend.match(`${API}/maps/${MAP_ID}/`)) {
      request.flush(problemBody('INTERNAL_ERROR', 500), { status: 500, statusText: 'Error' });
    }
    await settle();
    await fixture.whenStable();
    expect(screen.getByRole('heading', { name: 'This map could not be opened' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await settle();
    (await expectRequest(backend, `${API}/maps/${MAP_ID}/`)).flush({
      ...mapSummary(),
      id: MAP_ID,
      title: 'Back again',
    });
    await settle();
    await fixture.whenStable();
    expect(screen.queryByRole('heading', { name: 'This map could not be opened' })).toBeNull();
  });

  it('reports a failed reload with a retry toast', async () => {
    const { page, backend, toasts, fixture } = await setup();
    const retry = (page as unknown as { retry(): void }).retry.bind(page);
    retry();
    await settle();
    // The client retries failed reads; answer every attempt with the same error.
    for (let round = 0; round < 6; round += 1) {
      for (const request of backend.match(`${API}/maps/${MAP_ID}/snapshot/`)) {
        request.flush(problemBody('NOT_FOUND', 404), { status: 404, statusText: 'Not Found' });
      }
      await settle();
    }
    await fixture.whenStable();
    const toast = toasts.shown.find((shown) => shown.actionLabel === 'Try again');
    expect(toast?.tone).toBe('error');
    toast?.action?.();
    await settle();
    expect(backend.match(`${API}/maps/${MAP_ID}/snapshot/`).length).toBeGreaterThan(0);
  });

  it('explains a map that cannot be loaded or is refused before it opens', async () => {
    const { page, fixture, toasts } = await setup({ snapshotFails: true });
    expect(page.phase()).toBe('error');
    expect(toasts.shown).toHaveLength(0);
    expect(screen.getByRole('heading', { name: 'This map could not be opened' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await settle();
    await fixture.whenStable();
  });

  it.each([
    [4410, 'archived'],
    [4403, 'missing'],
  ] as const)('maps a %i close before hello to the %s state', async (code, phase) => {
    const { page } = await setup({ closeBeforeHello: code });
    expect(page.phase()).toBe(phase);
  });
});
