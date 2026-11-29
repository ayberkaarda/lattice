import { HttpTestingController } from '@angular/common/http/testing';
import type { Provider } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { render } from '@testing-library/angular';

import { TEST_USER, problemBody } from '../../../core/testing/auth-fixtures';
import { FakeWebSocketServer, ManualClock } from '../../../core/testing/fake-websocket';
import { expectRequest, provideApiTesting, settle } from '../../../core/testing/http-testing';
import { SOCKET_CLOCK, WEB_SOCKET_FACTORY } from '../../../core/ws/map-socket-env';
import { DialogService, ToastService } from '../../../shared/ui';
import { EXPORT_FONT_PRELOADER } from '../../export/map-exporter';
import { FakeDialogs, FakeToasts } from '../../workspaces/testing/workspace-testing';
import { FRAME_SCHEDULER } from '../canvas/map-canvas';
import type { MapSnapshot } from '../model/map-model';
import { MapEditorPage } from '../page/map-editor-page';
import { A, MAP_ID, snapshot } from '../store/testing/store-fixtures';
import { mapSummary } from './editor-fixtures';

/** Renders the editor page against the testing backend and a fake socket, up to a loaded map. */

/** The value, or a test failure when it is missing. */
export function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error('Expected a value.');
  }
  return value;
}

export const API = '/api/v1';
export const GRACE = '01900000-0000-7000-8000-0000000000e2';
export const OWN_CONNECTION = '01900000-0000-7000-8000-0000000000f1';
export const GRACE_CONNECTION = '01900000-0000-7000-8000-0000000000f2';

export interface EditorPageOptions {
  readonly summary?: object | null;
  readonly summaryStatus?: number;
  readonly snapshot?: MapSnapshot;
  readonly collapsed?: string[];
  readonly role?: 'owner' | 'editor' | 'viewer';
  readonly skipOpen?: boolean;
  /** Close the socket with this code right after it opened, before hello. */
  readonly closeBeforeHello?: number;
  readonly snapshotFails?: boolean;
  /** Use the real dialog service instead of the recording fake. */
  readonly realDialogs?: boolean;
  /** Extra providers (for example a draft storage). */
  readonly providers?: readonly Provider[];
}

// The harness returns a wide, test-only shape; its type is inferred on purpose.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
export async function setupEditorPage(options: EditorPageOptions = {}) {
  const server = new FakeWebSocketServer();
  const toasts = new FakeToasts();
  const dialogs = new FakeDialogs();
  const view = await render(MapEditorPage, {
    inputs: { slug: 'research-lab', mapId: MAP_ID },
    providers: [
      ...provideApiTesting(),
      provideRouter([]),
      { provide: WEB_SOCKET_FACTORY, useValue: server.factory },
      { provide: SOCKET_CLOCK, useValue: new ManualClock() },
      { provide: ToastService, useValue: toasts },
      { provide: EXPORT_FONT_PRELOADER, useValue: () => Promise.resolve() },
      ...(options.realDialogs === true ? [] : [{ provide: DialogService, useValue: dialogs }]),
      ...(options.providers ?? []),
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
      return { ...view, page, backend, server, toasts, dialogs };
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
      return { ...view, page, backend, server, toasts, dialogs };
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
  return { ...view, page, backend, server, toasts, dialogs };
}

export function sent(
  server: FakeWebSocketServer,
): { type: string; kind?: string; payload?: unknown }[] {
  return server.last.sentMessages as { type: string; kind?: string; payload?: unknown }[];
}

export function nodeBox(container: Element, id: string): Element {
  const box = container.querySelector(`[data-node-id="${id}"] .box`);
  if (box === null) throw new Error(`node ${id} not rendered`);
  return box;
}
