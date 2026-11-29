import { TestBed } from '@angular/core/testing';

import type {
  HelloMessage,
  OpSubmitMessage,
  PresenceUpdateMessage,
} from '../../../core/ws/generated/messages';
import { CURSOR_INTERVAL_MS, MapStore, PRESENCE_TTL_MS } from './map.store';
import type { QueueEvent } from './ops-queue';
import { MAP_DATA_SOURCE, MAP_SCHEDULER, MAP_TRANSPORT, VIEW_STATE_DATA_SOURCE } from './ports';
import {
  A,
  apiError,
  B,
  C,
  CLIENT,
  D,
  FakeDataSource,
  FakeScheduler,
  FakeTransport,
  flush,
  L1,
  MAP_ID,
  ME,
  node,
  op,
  OP_TIME,
  OTHER,
  ROOT,
  settingsOp,
  snapshot,
} from './testing/store-fixtures';
import { ViewStateStore } from './view-state.store';

function hello(overrides: Partial<HelloMessage> = {}): HelloMessage {
  return {
    type: 'hello',
    connection_id: 'conn-a',
    version: 5,
    role: 'editor',
    presence: [
      { connection_id: 'conn-a', user_id: ME, state: {} },
      { connection_id: 'conn-b', user_id: OTHER, state: { selection: [B], editing: null } },
    ],
    ...overrides,
  };
}

function setup() {
  const transport = new FakeTransport();
  const data = new FakeDataSource();
  const scheduler = new FakeScheduler();
  TestBed.configureTestingModule({
    providers: [
      MapStore,
      ViewStateStore,
      { provide: MAP_TRANSPORT, useValue: transport },
      { provide: MAP_DATA_SOURCE, useValue: data },
      { provide: VIEW_STATE_DATA_SOURCE, useValue: data },
      { provide: MAP_SCHEDULER, useValue: scheduler },
    ],
  });
  const store = TestBed.inject(MapStore);
  const events: QueueEvent[] = [];
  store.events.subscribe((event) => events.push(event));
  return { store, transport, data, scheduler, events, viewState: TestBed.inject(ViewStateStore) };
}

async function opened(options: { actorId?: string; role?: HelloMessage['role'] } = {}) {
  const context = setup();
  context.store.open(MAP_ID, {
    clientId: CLIENT,
    ...(options.actorId === undefined ? {} : { actorId: options.actorId }),
  });
  context.transport.emit(hello({ role: options.role ?? 'editor' }));
  context.data.snapshots[0]?.resolve(snapshot(5));
  context.data.collapsedCalls[0]?.resolve([]);
  await flush();
  return context;
}

function submissions(transport: FakeTransport): OpSubmitMessage[] {
  return transport.sent.filter(
    (message): message is OpSubmitMessage => message.type === 'op.submit',
  );
}

function presenceSent(transport: FakeTransport): PresenceUpdateMessage[] {
  return transport.sent.filter(
    (message): message is PresenceUpdateMessage => message.type === 'presence.update',
  );
}

describe('MapStore loading', () => {
  it('opens the socket first, then loads the snapshot on hello', async () => {
    const { store, transport, data } = setup();
    store.open(MAP_ID, { clientId: CLIENT });
    expect(transport.connected).toBe(MAP_ID);
    expect(store.status()).toBe('loading');
    expect(store.connectionState()).toBe('connecting');
    expect(data.snapshots).toHaveLength(0);
    transport.emit(hello());
    expect(data.snapshots).toHaveLength(1);
    data.snapshots[0]?.resolve(snapshot(5));
    await flush();
    expect(store.status()).toBe('ready');
    expect(store.connectionState()).toBe('open');
    expect(store.role()).toBe('editor');
    expect(store.canEdit()).toBe(true);
    expect(store.canonical().version).toBe(5);
  });

  it('derives the root, ordered children and the presence of other connections', async () => {
    const { store } = await opened();
    expect(store.rootId()).toBe(ROOT);
    expect(store.childrenOf(ROOT)).toEqual([A, B]);
    expect(store.childrenOf(D)).toEqual([]);
    expect(store.nodes().size).toBe(4);
    expect(store.links().size).toBe(1);
    expect(store.settings()).toEqual({});
    expect([...store.presence().keys()]).toEqual(['conn-b']);
    expect(store.presence().get('conn-b')).toMatchObject({ userId: OTHER, selection: [B] });
  });

  it('builds the visible tree honoring the collapsed set', async () => {
    const { store, viewState, data } = await opened();
    expect([...store.visibleTree().nodes.keys()]).toEqual([ROOT, A, C, B]);
    expect(store.visibleLinks().map((link) => link.id)).toEqual([L1]);
    void viewState.toggle(A);
    data.writes[0]?.answer.resolve(undefined);
    const tree = store.visibleTree();
    expect([...tree.nodes.keys()]).toEqual([ROOT, A, B]);
    expect(tree.nodes.get(A)).toMatchObject({ collapsed: true, hiddenChildren: 1, children: [] });
    expect(tree.nodes.get(B)).toMatchObject({ depth: 1, collapsed: false, text: 'B' });
    expect(store.visibleLinks()).toEqual([]);
    // Collapsing a leaf hides nothing.
    void viewState.toggle(C);
    expect(store.visibleTree().nodes.get(B)?.collapsed).toBe(false);
  });

  it('has an empty visible tree before loading', () => {
    const { store } = setup();
    expect(store.rootId()).toBeNull();
    expect(store.visibleTree().nodes.size).toBe(0);
  });
});

describe('MapStore editing', () => {
  it('creates a node optimistically and settles it on ack', async () => {
    const { store, transport } = await opened();
    const { nodeId, result } = store.createNode(ROOT, A, 'New');
    expect(result.ok).toBe(true);
    expect(nodeId).toMatch(/^[0-9a-f-]{36}$/);
    expect(store.childrenOf(ROOT)).toEqual([A, nodeId, B]);
    expect(store.pendingCount()).toBe(1);
    const [sent] = submissions(transport);
    expect(sent).toMatchObject({ client_id: CLIENT, client_seq: 1, kind: 'node.create' });
    transport.emit({
      type: 'op.ack',
      client_id: CLIENT,
      client_seq: 1,
      seq: 6,
      op: {
        ...op(
          6,
          'node.create',
          { node_id: nodeId, parent_id: ROOT, after_id: A, text: 'New', style: {} },
          { node: node(nodeId, ROOT, 'P', { text: 'New' }), rebalanced: [] },
        ),
        actor_id: ME,
        client_id: CLIENT,
        client_seq: 1,
      },
    });
    expect(store.pendingCount()).toBe(0);
    expect(store.canonical().nodes.get(nodeId)?.text).toBe('New');
    expect(store.undoTarget()).toBe(6);
  });

  it('expresses every edit as an intent', async () => {
    const { store } = await opened();
    expect(store.appendChild(A, 'last').result.ok).toBe(true);
    expect(store.updateText(B, 'B!').ok).toBe(true);
    expect(store.updateStyle(B, { color: '#abcdef' }).ok).toBe(true);
    expect(store.moveNode(C, ROOT, null).ok).toBe(true);
    expect(store.createLink(A, B, 'rel').result.ok).toBe(true);
    expect(store.updateLink(L1, 'why').ok).toBe(true);
    expect(store.updateSettings({ layout: 'horizontal' }).ok).toBe(true);
    expect(store.deleteLink(L1).ok).toBe(true);
    expect(store.view().nodes.get(B)).toMatchObject({ text: 'B!', style: { color: '#abcdef' } });
    expect(store.childrenOf(ROOT)[0]).toBe(C);
    expect(store.settings()).toEqual({ layout: 'horizontal' });
    expect(store.links().has(L1)).toBe(false);
    expect(store.pendingCount()).toBe(8);
  });

  it('prunes the selection when deleting a subtree and ends editing of a vanished node', async () => {
    const { store, transport } = await opened();
    store.select([A, C, B]);
    store.startEditing(C);
    expect(store.editingNodeId()).toBe(C);
    expect(store.deleteNode(A).ok).toBe(true);
    expect([...store.selection()]).toEqual([B]);
    expect(store.editingNodeId()).toBeNull();
    expect(store.deleteNode(ROOT)).toEqual({ ok: false, reason: 'ROOT_IMMUTABLE' });
    expect(submissions(transport)[0]).toMatchObject({
      kind: 'node.delete',
      payload: { node_id: A, base_seq: 5 },
    });
  });

  it('applies broadcasts of other actors', async () => {
    const { store, transport } = await opened();
    transport.emit({ type: 'op.broadcast', ...settingsOp(6) } as never);
    expect(store.canonical().version).toBe(6);
    expect(store.settings()).toEqual({ theme: 'moss' });
  });

  it('is read-only for viewers', async () => {
    const { store } = await opened({ role: 'viewer' });
    expect(store.canEdit()).toBe(false);
    expect(store.updateText(A, 'x')).toEqual({ ok: false, reason: 'READ_ONLY' });
    store.startEditing(A);
    expect(store.editingNodeId()).toBeNull();
  });

  it('refuses edits before a map is open', () => {
    const { store } = setup();
    expect(store.updateText(A, 'x')).toEqual({ ok: false, reason: 'NOT_READY' });
  });

  it('blocks writes after FORBIDDEN and surfaces the rejection', async () => {
    const { store, transport, events } = await opened();
    store.updateText(A, 'x');
    transport.emit({
      type: 'op.reject',
      client_id: CLIENT,
      client_seq: 1,
      reason: 'FORBIDDEN',
      detail: 'Viewers cannot edit.',
    });
    expect(store.writesBlocked()).toBe(true);
    expect(store.canEdit()).toBe(false);
    expect(events.map((event) => event.type)).toEqual(['rejected', 'writes-blocked']);
    // A later hello with an editing role lifts the block.
    transport.emit({ type: 'connection', state: 'reconnecting' });
    transport.emit(hello({ connection_id: 'conn-c' }));
    expect(store.writesBlocked()).toBe(false);
  });

  it('forwards uncorrelated errors and pong watermarks to the queue', async () => {
    const { store, transport, data, scheduler } = await opened();
    store.updateText(A, 'x');
    transport.emit({ type: 'error', reason: 'RATE_LIMITED', detail: 'retry in 0.100 s' });
    scheduler.advance(100);
    expect(submissions(transport)).toHaveLength(2);
    transport.emit({ type: 'pong', version: 7 });
    expect(data.pages.map((page) => page.since)).toEqual([5]);
  });
});

describe('MapStore connection', () => {
  it('records connection loss, clears presence and catches up on the next hello', async () => {
    const { store, transport, data } = await opened();
    transport.emit({ type: 'connection', state: 'closed', closeCode: 4403 });
    expect(store.connectionState()).toBe('closed');
    expect(store.closeCode()).toBe(4403);
    expect(store.presence().size).toBe(0);
    transport.emit({ type: 'connection', state: 'reconnecting' });
    expect(store.closeCode()).toBe(4403);
    transport.emit(hello({ connection_id: 'conn-c', version: 6 }));
    expect(store.closeCode()).toBeNull();
    expect(data.pages.map((page) => page.since)).toEqual([5]);
    // An open event alone does not change state; hello does.
    transport.emit({ type: 'connection', state: 'open' });
    expect(store.connectionState()).toBe('open');
  });

  it('treats a second hello on the same connection as a role change', async () => {
    const { store, transport, data } = await opened();
    transport.emit(hello({ role: 'viewer', version: 5 }));
    expect(store.role()).toBe('viewer');
    expect(store.canEdit()).toBe(false);
    expect(data.pages).toHaveLength(0);
    transport.emit(hello({ role: 'editor', version: 6 }));
    expect(data.pages.map((page) => page.since)).toEqual([5]);
  });

  it('closes the map and detaches from the transport', async () => {
    const { store, transport, viewState } = await opened();
    store.close();
    expect(transport.disconnects).toBe(1);
    expect(transport.listenerCount).toBe(0);
    expect(store.mapId()).toBeNull();
    expect(store.status()).toBe('idle');
    expect(viewState.mapId()).toBeNull();
    transport.emit(hello());
    expect(store.role()).toBeNull();
  });

  it('tears down the previous map when another one opens', async () => {
    const { store, transport } = await opened();
    store.open('other-map');
    expect(transport.disconnects).toBe(1);
    expect(transport.listenerCount).toBe(1);
    expect(store.mapId()).toBe('other-map');
    expect(store.canonical().nodes.size).toBe(0);
  });

  it('closes when the injector is destroyed', async () => {
    const { transport } = await opened();
    TestBed.resetTestingModule();
    expect(transport.disconnects).toBe(1);
  });

  it('reloads the snapshot on request', async () => {
    const { store, data } = await opened();
    const reloading = store.reload();
    data.snapshots[1]?.resolve(snapshot(8));
    await reloading;
    expect(store.canonical().version).toBe(8);
    store.close();
    await store.reload();
  });
});

describe('MapStore presence', () => {
  it('replaces the roster on snapshots and keeps fresh cursors', async () => {
    const { store, transport } = await opened();
    transport.emit({
      type: 'presence.update',
      connection_id: 'conn-b',
      user_id: OTHER,
      state: { cursor: { x: 1, y: 2 }, selection: [A], editing: A },
    });
    expect(store.presence().get('conn-b')).toMatchObject({
      cursor: { x: 1, y: 2 },
      selection: [A],
      editing: A,
    });
    transport.emit({
      type: 'presence.snapshot',
      presence: [
        { connection_id: 'conn-b', user_id: OTHER, state: { selection: [] } },
        { connection_id: 'conn-d', user_id: OTHER, state: {} },
      ],
    });
    expect(store.presence().get('conn-b')).toMatchObject({ cursor: { x: 1, y: 2 }, selection: [] });
    expect(store.presence().get('conn-d')).toMatchObject({ cursor: null, editing: null });
  });

  it('ignores updates echoed for the own connection', async () => {
    const { store, transport } = await opened();
    transport.emit({ type: 'presence.update', connection_id: 'conn-a', user_id: ME, state: {} });
    expect(store.presence().has('conn-a')).toBe(false);
  });

  it('expires entries and cursors after 30 s without observation', async () => {
    const { store, transport, scheduler } = await opened();
    transport.emit({
      type: 'presence.update',
      connection_id: 'conn-d',
      user_id: OTHER,
      state: { cursor: { x: 5, y: 5 } },
    });
    scheduler.advance(20_000);
    transport.emit({ type: 'presence.update', connection_id: 'conn-d', user_id: OTHER, state: {} });
    scheduler.advance(PRESENCE_TTL_MS - 15_000);
    // conn-b was last seen at hello time; conn-d's cursor is older than 30 s.
    expect(store.presence().has('conn-b')).toBe(false);
    expect(store.presence().get('conn-d')?.cursor).toBeNull();
    scheduler.advance(PRESENCE_TTL_MS);
    expect(store.presence().size).toBe(0);
  });

  it('shares selection and editing state', async () => {
    const { store, transport } = await opened();
    store.select([A]);
    store.toggleSelected(B);
    store.toggleSelected(A);
    store.clearSelection();
    store.clearSelection();
    store.startEditing(B);
    store.stopEditing();
    store.stopEditing();
    store.startEditing(D);
    expect(presenceSent(transport).map((message) => message.state)).toEqual([
      { selection: [A], editing: null },
      { selection: [A, B], editing: null },
      { selection: [B], editing: null },
      { selection: [], editing: null },
      { selection: [], editing: B },
      { selection: [], editing: null },
    ]);
  });

  it('lists only existing selected ids', async () => {
    const { store } = await opened();
    store.select([D, A]);
    expect(store.selectedIds()).toEqual([A]);
  });

  it('throttles cursor updates to 10 Hz, sending the latest position', async () => {
    const { store, transport, scheduler } = await opened();
    store.publishCursor({ x: 1, y: 1 });
    store.publishCursor({ x: 2, y: 2 });
    store.publishCursor({ x: 3, y: 3 });
    expect(presenceSent(transport).map((message) => message.state.cursor)).toEqual([
      { x: 1, y: 1 },
    ]);
    scheduler.advance(CURSOR_INTERVAL_MS);
    scheduler.advance(CURSOR_INTERVAL_MS);
    store.publishCursor(null);
    expect(presenceSent(transport).map((message) => message.state.cursor)).toEqual([
      { x: 1, y: 1 },
      { x: 3, y: 3 },
      null,
    ]);
  });

  it('does not publish a cursor without an open map', () => {
    const { store, transport } = setup();
    store.publishCursor({ x: 1, y: 1 });
    expect(transport.sent).toHaveLength(0);
  });
});

describe('MapStore undo and redo', () => {
  async function withOwnEdit() {
    const context = await opened({ actorId: ME });
    context.store.updateText(A, 'mine');
    context.transport.emit({
      type: 'op.broadcast',
      seq: 6,
      actor_id: ME,
      client_id: CLIENT,
      client_seq: 1,
      undo_of_seq: null,
      redo_of_seq: null,
      created_at: OP_TIME,
      kind: 'node.update_text',
      payload: { node_id: A, text: 'mine', prev_version: 1 },
      result: { version: 2 },
    });
    return context;
  }

  it('undoes the newest own operation and redoes the undo', async () => {
    const { store, data } = await withOwnEdit();
    expect(store.undoTarget()).toBe(6);
    const undoing = store.undo();
    await flush();
    expect(data.undos[0]?.body).toEqual({
      client_id: CLIENT,
      client_seq: 2,
      expected_target_seq: 6,
    });
    data.undos[0]?.answer.resolve(
      op(
        7,
        'node.update_text',
        { node_id: A, text: 'A' },
        { version: 3 },
        {
          actor_id: ME,
          client_id: CLIENT,
          client_seq: 2,
          undo_of_seq: 6,
        },
      ),
    );
    expect(await undoing).toEqual({ ok: true, seq: 7 });
    expect(store.view().nodes.get(A)?.text).toBe('A');
    expect(store.undoTarget()).toBeNull();
    expect(store.redoTarget()).toBe(7);

    const redoing = store.redo();
    await flush();
    expect(data.redos[0]?.body).toMatchObject({ expected_target_seq: 7 });
    data.redos[0]?.answer.resolve(
      op(
        8,
        'node.update_text',
        { node_id: A, text: 'mine' },
        { version: 4 },
        {
          actor_id: ME,
          redo_of_seq: 7,
        },
      ),
    );
    expect(await redoing).toEqual({ ok: true, seq: 8 });
    expect(store.undoTarget()).toBe(8);
  });

  it('waits for pending intents before choosing the target', async () => {
    const { store, data, transport } = await opened();
    store.updateSettings({ theme: 'iris' });
    const undoing = store.undo();
    await flush();
    expect(data.undos).toHaveLength(0);
    transport.emit({
      type: 'op.ack',
      client_id: CLIENT,
      client_seq: 1,
      seq: 6,
      op: settingsOp(6, { actor_id: ME, client_id: CLIENT, client_seq: 1 }),
    });
    await flush();
    expect(data.undos[0]?.body).toMatchObject({ expected_target_seq: 6 });
    data.undos[0]?.answer.reject(apiError('UNDO_CONFLICT'));
    expect(await undoing).toMatchObject({ ok: false, reason: 'UNDO_CONFLICT' });
    expect(data.pages.map((page) => page.since)).toEqual([6]);
  });

  it('reports nothing to undo', async () => {
    const { store, data } = await opened();
    expect(await store.redo()).toEqual({ ok: false, reason: 'NOTHING_TO_UNDO', error: null });
    expect(await store.undo()).toEqual({ ok: false, reason: 'NOTHING_TO_UNDO', error: null });
    expect(data.undos).toHaveLength(0);
  });

  it('reports an unexpected failure', async () => {
    const context = await withOwnEdit();
    const undoing = context.store.undo();
    await flush();
    context.data.undos[0]?.answer.reject(new Error('boom'));
    expect(await undoing).toMatchObject({ ok: false, reason: 'UNEXPECTED_RESPONSE' });
  });

  it('is unavailable without an open map', async () => {
    const { store } = setup();
    expect(await store.undo()).toEqual({ ok: false, reason: 'NOT_READY', error: null });
  });

  it('drops answers for a closed map', async () => {
    const context = await withOwnEdit();
    const undoing = context.store.undo();
    await flush();
    context.store.close();
    context.data.undos[0]?.answer.resolve(settingsOp(7, { actor_id: ME, undo_of_seq: 6 }));
    expect(await undoing).toEqual({ ok: true, seq: 7 });
    expect(context.store.canonical().version).toBe(0);
  });

  it('gives up when the map closes while waiting for pending intents', async () => {
    const { store } = await opened();
    store.updateSettings({ theme: 'iris' });
    const undoing = store.undo();
    store.close();
    expect(await undoing).toEqual({ ok: false, reason: 'NOT_READY', error: null });
  });

  it('learns the actor from the first own acknowledgement', async () => {
    const { store, transport } = await opened();
    store.updateSettings({ theme: 'iris' });
    transport.emit({
      type: 'op.ack',
      client_id: CLIENT,
      client_seq: 1,
      seq: 6,
      op: settingsOp(6, { actor_id: ME, client_id: CLIENT, client_seq: 1 }),
    });
    expect(store.undoTarget()).toBe(6);
    transport.emit({
      type: 'op.broadcast',
      ...settingsOp(7, { actor_id: OTHER }),
    } as never);
    expect(store.undoTarget()).toBe(6);
  });
});

describe('MapStore review round 1', () => {
  function mine(seq: number, meta: { undo_of_seq?: number; redo_of_seq?: number } = {}) {
    return settingsOp(seq, { actor_id: ME, ...meta });
  }

  async function withOwnEdit() {
    const context = await opened({ actorId: ME });
    context.data.history[0]?.answer.resolve({ results: [], hasMore: false });
    context.store.updateText(A, 'mine');
    context.transport.emit({
      type: 'op.broadcast',
      ...op(
        6,
        'node.update_text',
        { node_id: A, text: 'mine', prev_version: 1 },
        { version: 2 },
        {
          actor_id: ME,
          client_id: CLIENT,
          client_seq: 1,
        },
      ),
    } as never);
    await flush();
    return context;
  }

  it('P5-W1-03 rebuilds undo eligibility from history on load', async () => {
    const { store, data } = await opened({ actorId: ME });
    expect(data.history.map((page) => page.before)).toEqual([6]);
    data.history[0]?.answer.resolve({
      results: [settingsOp(5, { actor_id: OTHER }), mine(4), mine(3, { undo_of_seq: 2 }), mine(2)],
      hasMore: false,
    });
    await flush();
    expect(store.undoTarget()).toBe(4);
    expect(store.redoTarget()).toBeNull();
    // History rows are never applied to canonical state.
    expect(store.canonical().version).toBe(5);
  });

  it('P5-W1-03 keeps live operations that arrive while history loads', async () => {
    const { store, data, transport } = await opened({ actorId: ME });
    transport.emit({ type: 'op.broadcast', ...mine(6, { undo_of_seq: 4 }) } as never);
    expect(store.redoTarget()).toBe(6);
    data.history[0]?.answer.resolve({ results: [mine(4)], hasMore: false });
    await flush();
    expect(store.undoTarget()).toBeNull();
    expect(store.redoTarget()).toBe(6);
  });

  it('P5-W1-03 pages back until the actor has a full undo window or history ends', async () => {
    const { store, data } = await opened({ actorId: ME });
    data.history[0]?.answer.resolve({ results: [mine(5)], hasMore: true });
    await flush();
    expect(data.history.map((page) => page.before)).toEqual([6, 5]);
    data.history[1]?.answer.resolve({
      results: [mine(4, { undo_of_seq: 3 }), mine(3)],
      hasMore: false,
    });
    await flush();
    expect(store.undoTarget()).toBe(5);
  });

  it('P5-W1-03 rebuilds eligibility after a snapshot replacement', async () => {
    const { store, data } = await opened({ actorId: ME });
    data.history[0]?.answer.resolve({ results: [mine(4)], hasMore: false });
    await flush();
    const reloading = store.reload();
    data.snapshots[1]?.resolve(snapshot(20));
    await reloading;
    expect(data.history.map((page) => page.before)).toEqual([6, 21]);
    data.history[1]?.answer.resolve({
      results: [mine(18), mine(17, { undo_of_seq: 4 })],
      hasMore: false,
    });
    await flush();
    expect(store.undoTarget()).toBe(18);
  });

  it('P5-W1-03 keeps the live history when the history read fails', async () => {
    const { store, data, transport } = await opened({ actorId: ME });
    transport.emit({ type: 'op.broadcast', ...mine(6) } as never);
    data.history[0]?.answer.reject(apiError('SERVICE_UNAVAILABLE'));
    await flush();
    expect(store.undoTarget()).toBe(6);
  });

  it('P5-W1-04 replays an uncertain undo identically', async () => {
    const { store, data } = await withOwnEdit();
    const first = store.undo();
    await flush();
    data.undos[0]?.answer.reject(apiError('NETWORK_ERROR'));
    expect(await first).toMatchObject({ ok: false, reason: 'NETWORK_ERROR' });
    const second = store.undo();
    await flush();
    expect(data.undos[1]?.body).toEqual(data.undos[0]?.body);
    data.undos[1]?.answer.resolve(
      op(
        7,
        'node.update_text',
        { node_id: A, text: 'A' },
        { version: 3 },
        {
          actor_id: ME,
          client_id: CLIENT,
          client_seq: 2,
          undo_of_seq: 6,
        },
      ),
    );
    expect(await second).toEqual({ ok: true, seq: 7 });
    // Resolved: the next request is a new one.
    const redo = store.redo();
    await flush();
    expect(data.redos[0]?.body).toMatchObject({ client_seq: 3, expected_target_seq: 7 });
    data.redos[0]?.answer.reject(apiError('UNDO_CONFLICT'));
    await redo;
  });

  it('P5-W1-04 forgets a request after a definite answer', async () => {
    const { store, data } = await withOwnEdit();
    const first = store.undo();
    await flush();
    data.undos[0]?.answer.reject(apiError('UNDO_CONFLICT'));
    await first;
    const second = store.undo();
    await flush();
    expect(data.undos[1]?.body).toMatchObject({ client_seq: 3 });
    data.undos[1]?.answer.reject(apiError('UNDO_CONFLICT'));
    await second;
  });

  it('P5-W1-04 holds operation sends while an undo is in flight', async () => {
    const { store, data, transport } = await withOwnEdit();
    const undoing = store.undo();
    await flush();
    store.updateSettings({ theme: 'iris' });
    expect(submissions(transport)).toHaveLength(1);
    data.undos[0]?.answer.resolve(
      op(
        7,
        'node.update_text',
        { node_id: A, text: 'A' },
        { version: 3 },
        {
          actor_id: ME,
          undo_of_seq: 6,
        },
      ),
    );
    await undoing;
    await flush();
    expect(submissions(transport)).toHaveLength(2);
  });

  it('P5-W1-04 serializes concurrent undo calls', async () => {
    const { store, data } = await withOwnEdit();
    const first = store.undo();
    const second = store.undo();
    await flush();
    expect(data.undos).toHaveLength(1);
    data.undos[0]?.answer.resolve(
      op(
        7,
        'node.update_text',
        { node_id: A, text: 'A' },
        { version: 3 },
        {
          actor_id: ME,
          undo_of_seq: 6,
        },
      ),
    );
    expect(await first).toEqual({ ok: true, seq: 7 });
    expect(await second).toEqual({ ok: false, reason: 'NOTHING_TO_UNDO', error: null });
  });

  function undoOf6(meta: { client_seq?: number } = {}) {
    return op(
      7,
      'node.update_text',
      { node_id: A, text: 'A' },
      { version: 3 },
      { actor_id: ME, client_id: CLIENT, client_seq: 2, undo_of_seq: 6, ...meta },
    );
  }

  it('P5-W1-04 keeps writes held until an uncertain undo is replayed and resolved', async () => {
    const { store, data, transport, scheduler } = await withOwnEdit();
    const undoing = store.undo();
    await flush();
    store.updateSettings({ theme: 'iris' });
    data.undos[0]?.answer.reject(apiError('NETWORK_ERROR'));
    await undoing;
    await flush();
    // The undo may have committed: nothing else is sent before its identical replay resolves.
    expect(submissions(transport)).toHaveLength(1);
    scheduler.advance(1000);
    await flush();
    expect(data.undos[1]?.body).toEqual(data.undos[0]?.body);
    data.undos[1]?.answer.resolve(undoOf6());
    await flush();
    expect(store.view().nodes.get(A)?.text).toBe('A');
    expect(submissions(transport)).toHaveLength(2);
  });

  it('P5-W1-04 resolves an uncertain undo when its operation shows up in catch-up', async () => {
    const { store, data, transport, scheduler } = await withOwnEdit();
    const undoing = store.undo();
    await flush();
    store.updateSettings({ theme: 'iris' });
    data.undos[0]?.answer.reject(apiError('SERVICE_UNAVAILABLE'));
    await undoing;
    expect(data.pages.map((page) => page.since)).toEqual([6]);
    data.pages[0]?.answer.resolve({ results: [undoOf6()], hasMore: false });
    await flush();
    expect(submissions(transport)).toHaveLength(2);
    scheduler.advance(60_000);
    await flush();
    expect(data.undos).toHaveLength(1);
    // The identity is settled: the next undo is a new request.
    expect(store.undoTarget()).toBeNull();
  });

  it('P5-W1-04 releases writes after a definite answer to the replay', async () => {
    const { store, data, transport, scheduler } = await withOwnEdit();
    const undoing = store.undo();
    await flush();
    store.updateSettings({ theme: 'iris' });
    data.undos[0]?.answer.reject(apiError('NETWORK_ERROR'));
    await undoing;
    scheduler.advance(1000);
    await flush();
    data.undos[1]?.answer.reject(apiError('UNDO_CONFLICT'));
    await flush();
    expect(submissions(transport)).toHaveLength(2);
  });

  it('P5-W1-04 gives up after bounded replays, surfaces it and releases writes', async () => {
    const { store, data, transport, scheduler } = await withOwnEdit();
    const unresolved: string[] = [];
    store.undoUnresolved.subscribe((failure) => unresolved.push(failure.action));
    const undoing = store.undo();
    await flush();
    store.updateSettings({ theme: 'iris' });
    data.undos[0]?.answer.reject(apiError('NETWORK_ERROR'));
    await undoing;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      scheduler.advance(60_000);
      await flush();
      expect(submissions(transport)).toHaveLength(1);
      data.undos[attempt]?.answer.reject(apiError('NETWORK_ERROR'));
      await flush();
    }
    expect(data.undos).toHaveLength(6);
    expect(unresolved).toEqual(['undo']);
    expect(submissions(transport)).toHaveLength(2);
    scheduler.advance(120_000);
    await flush();
    expect(data.undos).toHaveLength(6);
    // A later undo still replays the same identity.
    const again = store.undo();
    await flush();
    expect(data.undos[6]?.body).toEqual(data.undos[0]?.body);
    data.undos[6]?.answer.resolve(undoOf6());
    expect(await again).toEqual({ ok: true, seq: 7 });
  });

  it('P5-W3-05 gives an unanswered undo a deadline, then replays it identically', async () => {
    const { store, data, transport, scheduler } = await withOwnEdit();
    let outcome: unknown = null;
    void store.undo().then((result) => {
      outcome = result;
    });
    await flush();
    store.updateSettings({ theme: 'iris' });
    scheduler.advance(9_999);
    await flush();
    expect(outcome).toBeNull();
    scheduler.advance(1);
    await flush();
    expect(outcome).toMatchObject({ ok: false, reason: 'TIMEOUT' });
    expect(submissions(transport)).toHaveLength(1);
    scheduler.advance(1000);
    await flush();
    expect(data.undos[1]?.body).toEqual(data.undos[0]?.body);
    // The first request answering late changes nothing; the replay settles it.
    data.undos[0]?.answer.reject(apiError('NETWORK_ERROR'));
    data.undos[1]?.answer.resolve(undoOf6());
    await flush();
    expect(submissions(transport)).toHaveLength(2);
    scheduler.advance(60_000);
    await flush();
    expect(data.undos).toHaveLength(2);
  });

  it('P5-W3-05 ingests a successful answer that arrives after the deadline', async () => {
    const { store, data, transport, scheduler } = await withOwnEdit();
    void store.undo();
    await flush();
    store.updateSettings({ theme: 'iris' });
    scheduler.advance(10_000);
    await flush();
    expect(submissions(transport)).toHaveLength(1);
    // No broadcast arrives; the late HTTP success is the only evidence.
    data.undos[0]?.answer.resolve(undoOf6());
    await flush();
    expect(store.canonical().version).toBe(7);
    expect(store.view().nodes.get(A)?.text).toBe('A');
    expect(submissions(transport)).toHaveLength(2);
    scheduler.advance(60_000);
    await flush();
    expect(data.undos).toHaveLength(1);
  });

  it('P5-W3-05 settles an in-flight undo when its own operation is broadcast', async () => {
    const { store, data, transport, scheduler } = await withOwnEdit();
    const undoing = store.undo();
    await flush();
    store.updateSettings({ theme: 'iris' });
    transport.emit({ type: 'op.broadcast', ...undoOf6() } as never);
    expect(store.view().nodes.get(A)?.text).toBe('A');
    expect(submissions(transport)).toHaveLength(2);
    // The late HTTP answer is harmless, and nothing is replayed.
    data.undos[0]?.answer.resolve(undoOf6());
    expect(await undoing).toEqual({ ok: true, seq: 7 });
    scheduler.advance(60_000);
    await flush();
    expect(data.undos).toHaveLength(1);
    expect(submissions(transport)).toHaveLength(2);
  });
});
