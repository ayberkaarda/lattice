import { HttpTestingController } from '@angular/common/http/testing';
import { Injector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';

import { provideApiTesting, settle } from '../../../core/testing/http-testing';
import {
  FIXTURE_CLIENT_ID as CLIENT_ID,
  FIXTURE_MAP_ID as MAP_ID,
  FIXTURE_NODE_ID as NODE_ID,
  FIXTURE_SNAPSHOT as SNAPSHOT,
  helloMessage as hello,
  passThroughOperation as createOperation,
} from '../testing/editor-fixtures';
import type { MapSocketMessage } from '../../../core/ws/inbound';
import {
  type ConnectionState,
  MapSocketService,
  type MapSocketStop,
} from '../../../core/ws/map-socket.service';
import { MapStore } from '../store/map.store';
import {
  MAP_DATA_SOURCE,
  MAP_TRANSPORT,
  type TransportEvent,
  VIEW_STATE_DATA_SOURCE,
} from '../store/ports';
import { ViewStateStore } from '../store/view-state.store';
import {
  provideMapEditor,
  RestMapDataSource,
  RestViewStateDataSource,
  SocketMapTransport,
} from './map-ports';

const API = '/api/v1';

class FakeSocket {
  readonly state = signal<ConnectionState>('idle');
  readonly stop = signal<MapSocketStop | null>(null);
  readonly inbound = new Subject<MapSocketMessage>();
  readonly messages = this.inbound.asObservable();
  readonly connect = vi.fn();
  readonly disconnect = vi.fn();
  readonly submit = vi.fn(() => 'sent' as const);
  readonly updatePresence = vi.fn(() => true);
}

function transportSetup() {
  const socket = new FakeSocket();
  TestBed.configureTestingModule({
    providers: [{ provide: MapSocketService, useValue: socket }, SocketMapTransport],
  });
  const transport = TestBed.inject(SocketMapTransport);
  const events: TransportEvent[] = [];
  const unsubscribe = transport.subscribe((event) => events.push(event));
  return { socket, transport, events, unsubscribe };
}

describe('SocketMapTransport', () => {
  it('forwards inbound messages and reports every non-open state change', () => {
    const { socket, transport, events, unsubscribe } = transportSetup();

    transport.connect(MAP_ID);
    expect(socket.connect).toHaveBeenCalledWith(MAP_ID);
    socket.state.set('connecting');
    TestBed.tick();
    expect(events).toEqual([{ type: 'connection', state: 'connecting' }]);

    const greeting = hello(3);
    socket.state.set('open');
    socket.inbound.next(greeting);
    TestBed.tick();
    expect(events.at(-1)).toBe(greeting);

    socket.state.set('reconnecting');
    TestBed.tick();
    TestBed.tick();
    expect(events.at(-1)).toEqual({ type: 'connection', state: 'reconnecting' });
    expect(events).toHaveLength(3);

    socket.stop.set({ reason: 'archived', code: null });
    socket.state.set('stopped');
    TestBed.tick();
    expect(events.at(-1)).toEqual({ type: 'connection', state: 'closed', closeCode: 4410 });

    socket.stop.set({ reason: 'forbidden', code: 4403 });
    socket.state.set('connecting');
    TestBed.tick();
    socket.state.set('stopped');
    TestBed.tick();
    expect(events.at(-1)).toEqual({ type: 'connection', state: 'closed', closeCode: 4403 });

    socket.stop.set(null);
    socket.state.set('idle');
    TestBed.tick();
    socket.state.set('stopped');
    TestBed.tick();
    expect(events.at(-1)).toEqual({ type: 'connection', state: 'closed', closeCode: 1000 });

    unsubscribe();
    socket.inbound.next(greeting);
    expect(events.at(-1)).not.toBe(greeting);
    transport.disconnect();
    expect(socket.disconnect).toHaveBeenCalled();
  });

  it('sends submissions without their type and presence as presence', () => {
    const { socket, transport } = transportSetup();

    const sent = transport.send({
      type: 'op.submit',
      client_id: CLIENT_ID,
      client_seq: 1,
      kind: 'node.update_text',
      payload: { node_id: NODE_ID, text: 'Hi', prev_version: 1 },
    });
    expect(sent).toBe(true);
    expect(socket.submit).toHaveBeenCalledWith({
      client_id: CLIENT_ID,
      client_seq: 1,
      kind: 'node.update_text',
      payload: { node_id: NODE_ID, text: 'Hi', prev_version: 1 },
    });

    socket.submit.mockReturnValueOnce('not-open' as never);
    expect(
      transport.send({
        type: 'op.submit',
        client_id: CLIENT_ID,
        client_seq: 2,
        kind: 'node.delete',
        payload: { node_id: NODE_ID, base_seq: 3 },
      }),
    ).toBe(false);

    expect(transport.send({ type: 'presence.update', state: { selection: [NODE_ID] } })).toBe(true);
    expect(socket.updatePresence).toHaveBeenCalledWith({ selection: [NODE_ID] });
  });

  it('stops listening when its injector is destroyed', () => {
    const { socket, events } = transportSetup();
    TestBed.resetTestingModule();
    socket.inbound.next(hello(1));
    expect(events).toHaveLength(0);
  });
});

describe('REST data sources', () => {
  function setup() {
    TestBed.configureTestingModule({
      providers: [...provideApiTesting(), RestMapDataSource, RestViewStateDataSource],
    });
    return {
      data: TestBed.inject(RestMapDataSource),
      viewState: TestBed.inject(RestViewStateDataSource),
      backend: TestBed.inject(HttpTestingController),
    };
  }

  it('reads snapshots, catch-up and history pages', async () => {
    const { data, backend } = setup();

    const snapshot = data.snapshot(MAP_ID);
    await settle();
    backend.expectOne(`${API}/maps/${MAP_ID}/snapshot/`).flush(SNAPSHOT);
    await expect(snapshot).resolves.toEqual(SNAPSHOT);

    const since = data.operationsSince(MAP_ID, 4);
    await settle();
    backend
      .expectOne((request) => request.url === `${API}/maps/${MAP_ID}/operations/`)
      .flush({ next: `${API}/maps/${MAP_ID}/operations/?since=5`, results: [createOperation(5)] });
    await expect(since).resolves.toEqual({ results: [createOperation(5)], hasMore: true });

    const before = data.operationsBefore(MAP_ID, 9);
    await settle();
    const request = backend.expectOne(
      (candidate) => candidate.url === `${API}/maps/${MAP_ID}/operations/`,
    );
    expect(request.request.params.get('before')).toBe('9');
    request.flush({ next: null, results: [] });
    await expect(before).resolves.toEqual({ results: [], hasMore: false });
  });

  it('sends undo and redo', async () => {
    const { data, backend } = setup();
    const body = { client_id: CLIENT_ID, client_seq: 3, expected_target_seq: 2 };

    const undo = data.undo(MAP_ID, body);
    await settle();
    backend.expectOne(`${API}/maps/${MAP_ID}/undo/`).flush(createOperation(6));
    await expect(undo).resolves.toEqual(createOperation(6));

    const redo = data.redo(MAP_ID, body);
    await settle();
    backend.expectOne(`${API}/maps/${MAP_ID}/redo/`).flush(createOperation(7));
    await expect(redo).resolves.toEqual(createOperation(7));
  });

  it('reads and writes the collapsed set', async () => {
    const { viewState, backend } = setup();
    const node = `${API}/maps/${MAP_ID}/view-state/nodes/${NODE_ID}/`;

    const collapsed = viewState.collapsed(MAP_ID);
    await settle();
    backend.expectOne(`${API}/maps/${MAP_ID}/view-state/`).flush({ collapsed: [NODE_ID] });
    await expect(collapsed).resolves.toEqual([NODE_ID]);

    const collapse = viewState.setCollapsed(MAP_ID, NODE_ID, true);
    await settle();
    const put = backend.expectOne(node);
    expect(put.request.method).toBe('PUT');
    put.flush({ node_id: NODE_ID, collapsed: true });
    await collapse;

    const expand = viewState.setCollapsed(MAP_ID, NODE_ID, false);
    await settle();
    const remove = backend.expectOne(node);
    expect(remove.request.method).toBe('DELETE');
    remove.flush(null, { status: 204, statusText: 'No Content' });
    await expand;
  });
});

describe('provideMapEditor', () => {
  it('scopes the socket, adapters and stores together', () => {
    TestBed.configureTestingModule({ providers: [...provideApiTesting()] });
    const injector = Injector.create({
      providers: provideMapEditor(),
      parent: TestBed.inject(Injector),
    });
    expect(injector.get(MAP_TRANSPORT)).toBe(injector.get(SocketMapTransport));
    expect(injector.get(MAP_DATA_SOURCE)).toBeInstanceOf(RestMapDataSource);
    expect(injector.get(VIEW_STATE_DATA_SOURCE)).toBeInstanceOf(RestViewStateDataSource);
    expect(injector.get(MapStore)).toBeDefined();
    expect(injector.get(ViewStateStore)).toBeDefined();
    expect(injector.get(MapSocketService)).not.toBe(TestBed.inject(MapSocketService));
  });
});
