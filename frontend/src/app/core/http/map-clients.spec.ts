import { HttpTestingController, type TestRequest } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { type Observable, firstValueFrom, toArray } from 'rxjs';

import { provideApiTesting } from '../testing/http-testing';
import {
  CLIENT_ID,
  MAP_ID,
  MAP_SUMMARY,
  NODE_ID,
  SNAPSHOT,
  TICKET,
  createOperation,
  settingsOperation,
} from '../testing/map-fixtures';
import { problemBody } from '../testing/auth-fixtures';
import { ApiError } from './api-error';
import { ExportsApi, filenameFromDisposition } from './exports-api';
import { MapsApi } from './maps-api';
import { NEWEST_BEFORE, OperationsApi, seqFromLink } from './operations-api';
import { RealtimeApi } from './realtime-api';
import { ViewStateApi } from './view-state-api';

const MAP_URL = `/api/v1/maps/${MAP_ID}`;

let active: HttpTestingController | null = null;

function setup(): HttpTestingController {
  TestBed.configureTestingModule({ providers: provideApiTesting() });
  active = TestBed.inject(HttpTestingController);
  return active;
}

interface Expectation {
  readonly method: string;
  readonly url: string;
  readonly body?: unknown;
  readonly response?: unknown;
  readonly status?: number;
  readonly headers?: Record<string, string>;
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
  request.flush(expected.response ?? null, {
    status: expected.status ?? 200,
    statusText: 'OK',
    headers: expected.headers ?? {},
  });
  return { value: await result, request };
}

async function failure<T>(
  backend: HttpTestingController,
  call: Observable<T>,
  url: string,
  response: string | object | null,
  status = 200,
): Promise<ApiError> {
  const result = firstValueFrom(call).then(
    () => {
      throw new Error('expected a failure');
    },
    (error: unknown) => error,
  );
  backend
    .expectOne((candidate) => candidate.urlWithParams === url)
    .flush(response, {
      status,
      statusText: 'Error',
    });
  const error = await result;
  expect(error).toBeInstanceOf(ApiError);
  return error as ApiError;
}

describe('map REST clients', () => {
  afterEach(() => {
    active?.verify();
    active = null;
  });

  describe('MapsApi', () => {
    it('calls each map endpoint and validates the map', async () => {
      const backend = setup();
      const api = TestBed.inject(MapsApi);
      const page = { next: null, previous: null, results: [MAP_SUMMARY] };

      const list = await check(backend, api.list('team', { search: 'road', archived: false }), {
        method: 'GET',
        url: '/api/v1/workspaces/team/maps/?search=road&archived=false',
        response: page,
      });
      expect(list.value.results).toEqual([MAP_SUMMARY]);
      await check(backend, api.create('team', { title: 'Roadmap' }), {
        method: 'POST',
        url: '/api/v1/workspaces/team/maps/',
        body: { title: 'Roadmap' },
        response: MAP_SUMMARY,
        status: 201,
      });
      const got = await check(backend, api.get(MAP_ID), {
        method: 'GET',
        url: `${MAP_URL}/`,
        response: MAP_SUMMARY,
      });
      expect(got.value).toEqual(MAP_SUMMARY);
      await check(backend, api.update(MAP_ID, { title: 'Plan' }), {
        method: 'PATCH',
        url: `${MAP_URL}/`,
        body: { title: 'Plan' },
        response: { ...MAP_SUMMARY, title: 'Plan' },
      });
      const archived = { ...MAP_SUMMARY, archived_at: '2026-11-02T10:00:00Z' };
      const archive = await check(backend, api.archive(MAP_ID), {
        method: 'POST',
        url: `${MAP_URL}/archive/`,
        response: archived,
      });
      expect(archive.value.archived_at).toBe('2026-11-02T10:00:00Z');
      await check(backend, api.unarchive(MAP_ID), {
        method: 'POST',
        url: `${MAP_URL}/unarchive/`,
        response: MAP_SUMMARY,
      });
      const copy = await check(backend, api.duplicate(MAP_ID), {
        method: 'POST',
        url: `${MAP_URL}/duplicate/`,
        body: {},
        response: MAP_SUMMARY,
        status: 201,
      });
      expect(copy.value.id).toBe(MAP_ID);
      await check(backend, api.duplicate(MAP_ID, { title: 'Copy', workspace: 'other' }), {
        method: 'POST',
        url: `${MAP_URL}/duplicate/`,
        body: { title: 'Copy', workspace: 'other' },
        response: MAP_SUMMARY,
        status: 201,
      });
    });

    it('pages through the maps of a workspace with the cursor of the next link', async () => {
      const backend = setup();
      const pager = TestBed.inject(MapsApi).pager('team', { ordering: '-updated_at' });

      const first = pager.loadMore();
      backend.expectOne('/api/v1/workspaces/team/maps/?ordering=-updated_at').flush({
        next: 'https://lattice.example/api/v1/workspaces/team/maps/?cursor=abc',
        previous: null,
        results: [MAP_SUMMARY],
      });
      await first;
      const second = pager.loadMore();
      backend
        .expectOne('/api/v1/workspaces/team/maps/?ordering=-updated_at&cursor=abc')
        .flush({ next: null, previous: null, results: [{ ...MAP_SUMMARY, id: 'map-2' }] });
      await second;
      expect(pager.items().map((item) => item.id)).toEqual([MAP_ID, 'map-2']);
      expect(pager.hasMore()).toBe(false);
    });

    it('returns a validated snapshot', async () => {
      const backend = setup();
      const { value } = await check(backend, TestBed.inject(MapsApi).snapshot(MAP_ID), {
        method: 'GET',
        url: `${MAP_URL}/snapshot/`,
        response: SNAPSHOT,
      });
      expect(value).toEqual(SNAPSHOT);
    });

    it.each([
      [
        'a node with an unknown style key',
        { ...SNAPSHOT, nodes: [{ ...SNAPSHOT.nodes[0], style: { size: 3 } }] },
      ],
      ['a negative version', { ...SNAPSHOT, version: -1 }],
      ['a fractional version', { ...SNAPSHOT, version: 1.5 }],
      ['settings with an unknown theme', { ...SNAPSHOT, settings: { theme: 'neon' } }],
      ['a malformed link', { ...SNAPSHOT, links: [{ id: 'l' }] }],
      ['no nodes array', { ...SNAPSHOT, nodes: null }],
    ])('rejects a snapshot with %s', async (_name, body) => {
      const backend = setup();
      const error = await failure(
        backend,
        TestBed.inject(MapsApi).snapshot(MAP_ID),
        `${MAP_URL}/snapshot/`,
        body,
      );
      expect(error.reason).toBe('UNEXPECTED_RESPONSE');
    });

    it('rejects a map with a missing count', async () => {
      const backend = setup();
      const partial = Object.fromEntries(
        Object.entries(MAP_SUMMARY).filter(([key]) => key !== 'node_count'),
      );
      const error = await failure(
        backend,
        TestBed.inject(MapsApi).get(MAP_ID),
        `${MAP_URL}/`,
        partial,
      );
      expect(error.reason).toBe('UNEXPECTED_RESPONSE');
    });

    it('maps a Problem Details answer to its reason', async () => {
      const backend = setup();
      const error = await failure(
        backend,
        TestBed.inject(MapsApi).archive(MAP_ID),
        `${MAP_URL}/archive/`,
        problemBody('FORBIDDEN', 403),
        403,
      );
      expect(error.reason).toBe('FORBIDDEN');
    });
  });

  describe('OperationsApi', () => {
    it('catches up with ?since= and validates every operation', async () => {
      const backend = setup();
      const page = { next: null, results: [createOperation(1), settingsOperation(2)] };
      const { value } = await check(backend, TestBed.inject(OperationsApi).catchUp(MAP_ID, 0), {
        method: 'GET',
        url: `${MAP_URL}/operations/?since=0`,
        response: page,
      });
      expect(value.results.map((operation) => operation.seq)).toEqual([1, 2]);
    });

    it('passes page_size when given', async () => {
      const backend = setup();
      await check(backend, TestBed.inject(OperationsApi).catchUp(MAP_ID, 7, 50), {
        method: 'GET',
        url: `${MAP_URL}/operations/?since=7&page_size=50`,
        response: { next: null, results: [] },
      });
    });

    it('rejects a page holding an operation the contract does not allow', async () => {
      const backend = setup();
      const bad = { ...createOperation(1), payload: { node_id: NODE_ID } };
      const error = await failure(
        backend,
        TestBed.inject(OperationsApi).catchUp(MAP_ID, 0),
        `${MAP_URL}/operations/?since=0`,
        { next: null, results: [bad] },
      );
      expect(error.reason).toBe('UNEXPECTED_RESPONSE');
    });

    it('surfaces STALE_MAP from catch-up', async () => {
      const backend = setup();
      const error = await failure(
        backend,
        TestBed.inject(OperationsApi).catchUp(MAP_ID, 3),
        `${MAP_URL}/operations/?since=3`,
        problemBody('STALE_MAP', 410),
        410,
      );
      expect(error.reason).toBe('STALE_MAP');
    });

    it('follows catch-up pages from the cursor of each next link', async () => {
      const backend = setup();
      const pages = firstValueFrom(
        TestBed.inject(OperationsApi).catchUpAll(MAP_ID, 0, 1).pipe(toArray()),
      );
      backend.expectOne(`${MAP_URL}/operations/?since=0&page_size=1`).flush({
        next: `https://elsewhere.example${MAP_URL}/operations/?page_size=1&since=1`,
        results: [createOperation(1)],
      });
      backend.expectOne(`${MAP_URL}/operations/?since=1&page_size=1`).flush({
        next: null,
        results: [settingsOperation(2)],
      });
      const result = await pages;
      expect(result.flatMap((page) => page.results.map((operation) => operation.seq))).toEqual([
        1, 2,
      ]);
    });

    it('reads history newest first with ?before=', async () => {
      const backend = setup();
      const api = TestBed.inject(OperationsApi);
      await check(backend, api.history(MAP_ID), {
        method: 'GET',
        url: `${MAP_URL}/operations/?before=${String(NEWEST_BEFORE)}`,
        response: { next: null, results: [] },
      });
      await check(backend, api.history(MAP_ID, 10, 20), {
        method: 'GET',
        url: `${MAP_URL}/operations/?before=10&page_size=20`,
        response: { next: null, results: [settingsOperation(9)] },
      });
    });

    it('pages the history with a signal pager', async () => {
      const backend = setup();
      const pager = TestBed.inject(OperationsApi).historyPager(MAP_ID, 1);
      expect(pager.hasMore()).toBe(true);

      const first = pager.loadMore();
      expect(pager.loading()).toBe(true);
      void pager.loadMore();
      backend
        .expectOne(`${MAP_URL}/operations/?before=${String(NEWEST_BEFORE)}&page_size=1`)
        .flush({
          next: `${MAP_URL}/operations/?before=2&page_size=1`,
          results: [settingsOperation(2)],
        });
      await first;
      const second = pager.loadMore();
      backend
        .expectOne(`${MAP_URL}/operations/?before=2&page_size=1`)
        .flush({ next: null, results: [createOperation(1)] });
      await second;
      expect(pager.items().map((operation) => operation.seq)).toEqual([2, 1]);
      expect(pager.hasMore()).toBe(false);
      await pager.loadMore();

      const reload = pager.reload();
      backend
        .expectOne(`${MAP_URL}/operations/?before=${String(NEWEST_BEFORE)}&page_size=1`)
        .flush(problemBody('NOT_FOUND', 404), { status: 404, statusText: 'Error' });
      await reload;
      expect(pager.items()).toEqual([]);
      expect(pager.error()?.reason).toBe('NOT_FOUND');
      expect(pager.loading()).toBe(false);
    });

    it('drops a history page that arrives after a reload', async () => {
      const backend = setup();
      const pager = TestBed.inject(OperationsApi).historyPager(MAP_ID);
      const url = `${MAP_URL}/operations/?before=${String(NEWEST_BEFORE)}`;
      const stale = pager.loadMore();
      const fresh = pager.reload();
      const [old, current] = backend.match(url);
      current?.flush({ next: null, results: [settingsOperation(3)] });
      old?.flush({ next: null, results: [settingsOperation(1)] });
      await Promise.all([stale, fresh]);
      expect(pager.items().map((operation) => operation.seq)).toEqual([3]);

      const failing = pager.reload();
      const again = pager.reload();
      const [lost, kept] = backend.match(url);
      kept?.flush({ next: null, results: [] });
      lost?.flush(problemBody('NOT_FOUND', 404), { status: 404, statusText: 'Error' });
      await Promise.all([failing, again]);
      expect(pager.error()).toBeNull();
    });

    it('submits, undoes and redoes with validated canonical answers', async () => {
      const backend = setup();
      const api = TestBed.inject(OperationsApi);
      const submission = {
        client_id: CLIENT_ID,
        client_seq: 4,
        kind: 'map.update_settings' as const,
        payload: { settings_patch: { theme: 'moss' as const } },
      };
      const submitted = await check(backend, api.submit(MAP_ID, submission), {
        method: 'POST',
        url: `${MAP_URL}/operations/`,
        body: submission,
        response: settingsOperation(5, 4),
        status: 201,
      });
      expect(submitted.value.seq).toBe(5);
      const undoBody = { client_id: CLIENT_ID, client_seq: 5, expected_target_seq: 5 };
      await check(backend, api.undo(MAP_ID, undoBody), {
        method: 'POST',
        url: `${MAP_URL}/undo/`,
        body: undoBody,
        response: { ...settingsOperation(6, 5), undo_of_seq: 5 },
        status: 201,
      });
      const redoBody = { client_id: CLIENT_ID, client_seq: 6, expected_target_seq: 6 };
      const redone = await check(backend, api.redo(MAP_ID, redoBody), {
        method: 'POST',
        url: `${MAP_URL}/redo/`,
        body: redoBody,
        response: { ...settingsOperation(7, 6), redo_of_seq: 6 },
        status: 200,
      });
      expect(redone.value.redo_of_seq).toBe(6);
    });

    it('keeps the undo conflict sub-reason in detail', async () => {
      const backend = setup();
      const error = await failure(
        backend,
        TestBed.inject(OperationsApi).undo(MAP_ID, {
          client_id: CLIENT_ID,
          client_seq: 1,
          expected_target_seq: 3,
        }),
        `${MAP_URL}/undo/`,
        { ...problemBody('UNDO_CONFLICT', 409), detail: 'TARGET_CHANGED' },
        409,
      );
      expect(error.reason).toBe('UNDO_CONFLICT');
      expect(error.detail).toBe('TARGET_CHANGED');
    });
  });

  describe('seqFromLink', () => {
    it.each([
      [null, 'since', null],
      ['', 'since', null],
      ['/x/?since=12', 'since', 12],
      ['https://a.example/x/?before=9&page_size=2', 'before', 9],
      ['/x/?before=9', 'since', null],
      ['/x/?since=-1', 'since', null],
      ['/x/?since=1e3', 'since', null],
      ['/x/?since=99999999999999999', 'since', null],
      ['http://[bad', 'since', null],
    ] as const)('reads %s as %s → %s', (link, name, expected) => {
      expect(seqFromLink(link, name)).toBe(expected);
    });
  });

  describe('ViewStateApi', () => {
    it('reads, collapses and expands nodes of the caller', async () => {
      const backend = setup();
      const api = TestBed.inject(ViewStateApi);
      const state = await check(backend, api.get(MAP_ID), {
        method: 'GET',
        url: `${MAP_URL}/view-state/`,
        response: { collapsed: [NODE_ID] },
      });
      expect(state.value.collapsed).toEqual([NODE_ID]);
      const collapsed = await check(backend, api.collapse(MAP_ID, NODE_ID), {
        method: 'PUT',
        url: `${MAP_URL}/view-state/nodes/${NODE_ID}/`,
        body: { collapsed: true },
        response: { node_id: NODE_ID, collapsed: true },
      });
      expect(collapsed.value).toEqual({ node_id: NODE_ID, collapsed: true });
      const expanded = await check(backend, api.expand(MAP_ID, NODE_ID), {
        method: 'DELETE',
        url: `${MAP_URL}/view-state/nodes/${NODE_ID}/`,
        status: 204,
      });
      expect(expanded.value).toBeUndefined();
    });

    it('rejects a view state that is not a list of ids', async () => {
      const backend = setup();
      const error = await failure(
        backend,
        TestBed.inject(ViewStateApi).get(MAP_ID),
        `${MAP_URL}/view-state/`,
        { collapsed: [1] },
      );
      expect(error.reason).toBe('UNEXPECTED_RESPONSE');
    });
  });

  describe('RealtimeApi', () => {
    it('posts the map id and returns the ticket', async () => {
      const backend = setup();
      const { value } = await check(backend, TestBed.inject(RealtimeApi).ticket(MAP_ID), {
        method: 'POST',
        url: '/api/v1/realtime/tickets/',
        body: { map_id: MAP_ID },
        response: { ticket: TICKET, expires_in: 30 },
        status: 201,
      });
      expect(value.ticket).toBe(TICKET);
    });

    it('rejects a ticket that could change the socket URL', async () => {
      const backend = setup();
      const error = await failure(
        backend,
        TestBed.inject(RealtimeApi).ticket(MAP_ID),
        '/api/v1/realtime/tickets/',
        { ticket: `${TICKET.slice(0, 40)}&a=`, expires_in: 30 },
      );
      expect(error.reason).toBe('UNEXPECTED_RESPONSE');
    });
  });

  describe('ExportsApi', () => {
    it('downloads Markdown with the server file name', async () => {
      const backend = setup();
      const { value } = await check(
        backend,
        TestBed.inject(ExportsApi).download(MAP_ID, 'markdown'),
        {
          method: 'GET',
          url: `${MAP_URL}/export/?kind=markdown`,
          response: '- Roadmap\n',
          headers: { 'Content-Disposition': 'attachment; filename="Roadmap.md"' },
        },
      );
      expect(value.filename).toBe('Roadmap.md');
      expect(value.mediaType).toBe('text/markdown');
      expect(value.text).toBe('- Roadmap\n');
      expect(value.blob.type).toBe('text/markdown');
      expect(value.blob.size).toBe(10);
    });

    it('downloads JSON and falls back to a default name', async () => {
      const backend = setup();
      const { value } = await check(backend, TestBed.inject(ExportsApi).download(MAP_ID, 'json'), {
        method: 'GET',
        url: `${MAP_URL}/export/?kind=json`,
        response: '{"schema_version":1}',
      });
      expect(value.filename).toBe('map.json');
      expect(value.mediaType).toBe('application/json');
    });

    it('turns an empty body into an empty file', async () => {
      const backend = setup();
      const { value } = await check(
        backend,
        TestBed.inject(ExportsApi).download(MAP_ID, 'markdown'),
        {
          method: 'GET',
          url: `${MAP_URL}/export/?kind=markdown`,
          response: null,
        },
      );
      expect(value.text).toBe('');
      expect(value.filename).toBe('map.md');
    });

    it('maps a Problem Details text body to its reason', async () => {
      const backend = setup();
      const error = await failure(
        backend,
        TestBed.inject(ExportsApi).download(MAP_ID, 'json'),
        `${MAP_URL}/export/?kind=json`,
        JSON.stringify(problemBody('LIMIT_EXCEEDED', 409)),
        409,
      );
      expect(error.reason).toBe('LIMIT_EXCEEDED');
    });
  });

  describe('filenameFromDisposition', () => {
    it.each([
      [null, null],
      ['attachment', null],
      ['attachment; filename="plan.md"', 'plan.md'],
      ['attachment; filename=plan.json', 'plan.json'],
      ['attachment; filename="say \\"hi\\".md"', 'say "hi".md'],
      ["attachment; filename*=utf-8''Pl%C3%A4ne.md", 'Pläne.md'],
      ['attachment; filename="fallback.md"; filename*=utf-8\'\'%E2%9C%93.md', '✓.md'],
      ['attachment; filename*=utf-8\'\'%E0%A4%A; filename="plain.md"', 'plain.md'],
      ['attachment; filename="../../etc/passwd"', '.._.._etc_passwd'],
      ['attachment; filename=""', null],
      ["attachment; filename*=utf-8''%20", null],
    ])('reads %s as %s', (header, expected) => {
      expect(filenameFromDisposition(header)).toBe(expected);
    });
  });
});
