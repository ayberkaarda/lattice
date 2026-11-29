import type {
  CanonicalOperation,
  OpRejectMessage,
  OpSubmitMessage,
} from '../../../core/ws/generated/messages';
import { buildChildrenIndex } from './ops-reducer';
import { OpsQueue, type OpsQueueOptions, type QueueEvent, retryDelayFrom } from './ops-queue';
import {
  A,
  apiError,
  B,
  C,
  CLIENT,
  D,
  FakeDataSource,
  FakeScheduler,
  flush,
  L1,
  L2,
  MAP_ID,
  ME,
  node,
  op,
  OTHER_CLIENT,
  ROOT,
  settingsOp,
  snapshot,
} from './testing/store-fixtures';

function setup(overrides: Partial<OpsQueueOptions> = {}) {
  const scheduler = new FakeScheduler();
  const data = new FakeDataSource();
  const sent: OpSubmitMessage[] = [];
  const events: QueueEvent[] = [];
  const applied: number[] = [];
  const socket = { open: true };
  let changes = 0;
  const queue = new OpsQueue({
    mapId: MAP_ID,
    clientId: CLIENT,
    send: (message) => {
      if (!socket.open) {
        return false;
      }
      sent.push(message);
      return true;
    },
    data,
    scheduler,
    onEvent: (event) => events.push(event),
    onApplied: (operation) => applied.push(operation.seq),
    onChange: () => {
      changes += 1;
    },
    ...overrides,
  });
  return { queue, scheduler, data, sent, events, applied, socket, changes: () => changes };
}

async function ready(version = 5, overrides: Partial<OpsQueueOptions> = {}) {
  const context = setup(overrides);
  const opened = context.queue.connectionOpened(version);
  context.data.snapshots[0]?.resolve(snapshot(version));
  await opened;
  return context;
}

/** An own canonical operation for submission `clientSeq`. */
function own(operation: CanonicalOperation, clientSeq: number): CanonicalOperation {
  return { ...operation, actor_id: ME, client_id: CLIENT, client_seq: clientSeq };
}

function textOp(seq: number, nodeId: string, text: string, version: number, clientSeq?: number) {
  const operation = op(
    seq,
    'node.update_text',
    { node_id: nodeId, text, prev_version: version - 1 },
    { version },
  );
  return clientSeq === undefined ? operation : own(operation, clientSeq);
}

function reject(clientSeq: number, overrides: Partial<OpRejectMessage> = {}): OpRejectMessage {
  return {
    type: 'op.reject',
    client_id: CLIENT,
    client_seq: clientSeq,
    reason: 'VERSION_CONFLICT',
    detail: 'The node version has changed.',
    ...overrides,
  };
}

function eventsOf<T extends QueueEvent['type']>(events: readonly QueueEvent[], type: T) {
  return events.filter((event): event is Extract<QueueEvent, { type: T }> => event.type === type);
}

describe('OpsQueue loading', () => {
  it('refuses intents before the first snapshot', () => {
    const { queue } = setup();
    expect(queue.cursor).toBeNull();
    expect(queue.status).toBe('loading');
    expect(queue.submit({ kind: 'node.delete', payload: { node_id: A } })).toEqual({
      ok: false,
      reason: 'NOT_READY',
    });
  });

  it('buffers broadcasts before the snapshot, then drops covered ones and applies the rest', async () => {
    const { queue, data, applied } = setup();
    const opened = queue.connectionOpened(7);
    queue.ingest(settingsOp(5));
    queue.ingest(settingsOp(7));
    queue.ingest(settingsOp(6));
    queue.ingest(settingsOp(6));
    expect(queue.bufferedSeqs).toEqual([5, 6, 7]);
    data.snapshots[0]?.resolve(snapshot(5));
    await opened;
    expect(queue.status).toBe('ready');
    expect(queue.cursor).toBe(7);
    expect(applied).toEqual([6, 7]);
    expect(queue.bufferedSeqs).toEqual([]);
    expect(data.pages).toHaveLength(0);
  });

  it('catches up after install when the hello watermark is ahead of the snapshot', async () => {
    const { queue, data } = setup();
    const opened = queue.connectionOpened(9);
    data.snapshots[0]?.resolve(snapshot(5));
    await opened;
    expect(data.pages.map((page) => page.since)).toEqual([5]);
    data.pages[0]?.answer.resolve({ results: [settingsOp(6), settingsOp(7)], hasMore: false });
    await flush();
    expect(queue.cursor).toBe(7);
  });

  it('reports a failed snapshot and can reload again', async () => {
    const { queue, data, events } = setup();
    const opened = queue.connectionOpened(5);
    data.snapshots[0]?.reject(apiError('SERVICE_UNAVAILABLE'));
    await opened;
    expect(queue.status).toBe('error');
    expect(eventsOf(events, 'snapshot-failed')).toHaveLength(1);
    const again = queue.reload();
    expect(queue.reload()).toBe(again);
    data.snapshots[1]?.resolve(snapshot(5));
    await again;
    expect(queue.status).toBe('ready');
  });
});

describe('OpsQueue submissions', () => {
  it('sends one submission at a time with a fresh identity and applies it optimistically', async () => {
    const { queue, sent } = await ready();
    const first = queue.submit({
      kind: 'node.create',
      payload: { node_id: D, parent_id: ROOT, after_id: B, text: 'D', style: {} },
    });
    const second = queue.submit({ kind: 'node.update_text', payload: { node_id: D, text: 'D2' } });
    expect(first).toEqual({ ok: true, clientSeq: 1 });
    expect(second).toEqual({ ok: true, clientSeq: 2 });
    expect(sent).toEqual([
      {
        type: 'op.submit',
        client_id: CLIENT,
        client_seq: 1,
        kind: 'node.create',
        payload: { node_id: D, parent_id: ROOT, after_id: B, text: 'D', style: {} },
      },
    ]);
    expect(queue.view.nodes.get(D)?.text).toBe('D2');
    expect(queue.canonical.nodes.has(D)).toBe(false);
    expect(queue.pendingCount).toBe(2);
  });

  it('refuses an intent that does not apply to the current view', async () => {
    const { queue, sent } = await ready();
    expect(queue.submit({ kind: 'node.delete', payload: { node_id: ROOT } })).toEqual({
      ok: false,
      reason: 'ROOT_IMMUTABLE',
    });
    expect(queue.submit({ kind: 'node.update_text', payload: { node_id: D, text: '' } })).toEqual({
      ok: false,
      reason: 'NODE_MISSING',
    });
    expect(queue.submit({ kind: 'link.update', payload: { link_id: L2, label: null } })).toEqual({
      ok: false,
      reason: 'LINK_MISSING',
    });
    expect(sent).toHaveLength(0);
  });

  it('settles on ack, then sends the next body against the acknowledged version', async () => {
    const { queue, sent, applied } = await ready();
    queue.submit({
      kind: 'node.create',
      payload: { node_id: D, parent_id: ROOT, after_id: null, text: '', style: {} },
    });
    queue.submit({ kind: 'node.update_text', payload: { node_id: D, text: 'hello' } });
    queue.ingest(
      own(
        op(
          6,
          'node.create',
          { node_id: D, parent_id: ROOT, after_id: null, text: '', style: {} },
          { node: node(D, ROOT, '5'), rebalanced: [] },
        ),
        1,
      ),
    );
    expect(queue.actorId).toBe(ME);
    expect(applied).toEqual([6]);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      client_seq: 2,
      kind: 'node.update_text',
      payload: { node_id: D, text: 'hello', prev_version: 1 },
    });
    // The own broadcast after the ack is a duplicate.
    queue.ingest(
      own(
        op(
          6,
          'node.create',
          { node_id: D, parent_id: ROOT, after_id: null, text: '', style: {} },
          { node: node(D, ROOT, '5'), rebalanced: [] },
        ),
        1,
      ),
    );
    expect(applied).toEqual([6]);
    expect(queue.pendingCount).toBe(1);
  });

  it('keeps an accepted submission behind a gap until its effect is incorporated', async () => {
    const { queue, sent, scheduler, data } = await ready();
    queue.submit({ kind: 'node.update_text', payload: { node_id: A, text: 'mine' } });
    queue.submit({ kind: 'node.update_text', payload: { node_id: A, text: 'mine again' } });
    queue.ingest(textOp(7, A, 'mine', 2, 1));
    expect(queue.cursor).toBe(5);
    expect(queue.pendingCount).toBe(2);
    expect(queue.view.nodes.get(A)?.text).toBe('mine again');
    expect(sent).toHaveLength(1);
    scheduler.advance(500);
    expect(data.pages.map((page) => page.since)).toEqual([5]);
    data.pages[0]?.answer.resolve({
      results: [settingsOp(6), textOp(7, A, 'mine', 2, 1)],
      hasMore: false,
    });
    await flush();
    expect(queue.cursor).toBe(7);
    expect(queue.pendingCount).toBe(1);
    expect(sent[1]).toMatchObject({ payload: { node_id: A, text: 'mine again', prev_version: 2 } });
  });

  it('settles a request whose broadcast arrives before the ack', async () => {
    const { queue, applied } = await ready();
    queue.submit({ kind: 'map.update_settings', payload: { settings_patch: { theme: 'moss' } } });
    const accepted = own(settingsOp(6), 1);
    queue.ingest(accepted);
    queue.ingest(accepted);
    expect(applied).toEqual([6]);
    expect(queue.pendingCount).toBe(0);
    expect(queue.canonical.settings).toEqual({ theme: 'moss' });
  });

  it('keeps the intent queued when the socket does not take it', async () => {
    const { queue, sent, socket } = await ready();
    socket.open = false;
    queue.submit({ kind: 'link.delete', payload: { link_id: L1 } });
    expect(sent).toHaveLength(0);
    socket.open = true;
    queue.setWritable(true);
    expect(sent).toHaveLength(1);
  });

  it('allocates increasing client sequences shared with REST writes', async () => {
    const { queue } = await ready();
    expect(queue.allocateClientSeq()).toBe(1);
    expect(queue.submit({ kind: 'link.delete', payload: { link_id: L1 } })).toEqual({
      ok: true,
      clientSeq: 2,
    });
  });
});

describe('OpsQueue ordering', () => {
  it('buffers out-of-order operations and applies them once contiguous', async () => {
    const { queue, applied, scheduler, data } = await ready();
    queue.ingest(settingsOp(8));
    queue.ingest(settingsOp(7));
    expect(queue.bufferedSeqs).toEqual([7, 8]);
    expect(scheduler.pending).toBe(1);
    queue.ingest(settingsOp(6));
    expect(applied).toEqual([6, 7, 8]);
    expect(queue.bufferedSeqs).toEqual([]);
    expect(scheduler.pending).toBe(0);
    scheduler.advance(1000);
    expect(data.pages).toHaveLength(0);
  });

  it('ignores duplicate sequences', async () => {
    const { queue, applied } = await ready();
    queue.ingest(settingsOp(6));
    queue.ingest(settingsOp(6));
    queue.ingest(settingsOp(3));
    queue.ingest(settingsOp(8));
    queue.ingest(settingsOp(8));
    expect(applied).toEqual([6]);
    expect(queue.bufferedSeqs).toEqual([8]);
  });

  it('catches up after a gap of 500 ms; later arrivals do not restart the timer', async () => {
    const { queue, scheduler, data, applied } = await ready();
    queue.ingest(settingsOp(7));
    scheduler.advance(300);
    queue.ingest(settingsOp(9));
    scheduler.advance(199);
    expect(data.pages).toHaveLength(0);
    scheduler.advance(1);
    expect(data.pages.map((page) => page.since)).toEqual([5]);
    data.pages[0]?.answer.resolve({ results: [settingsOp(6), settingsOp(7)], hasMore: true });
    await flush();
    expect(data.pages.map((page) => page.since)).toEqual([5, 7]);
    data.pages[1]?.answer.resolve({ results: [settingsOp(8), settingsOp(9)], hasMore: false });
    await flush();
    expect(applied).toEqual([6, 7, 8, 9]);
    queue.ingest(settingsOp(7));
    expect(applied).toEqual([6, 7, 8, 9]);
  });

  it('catches up immediately on a watermark above the cursor and coalesces requests', async () => {
    const { queue, data } = await ready();
    queue.observeWatermark(5);
    expect(data.pages).toHaveLength(0);
    queue.observeWatermark(6);
    queue.observeWatermark(7);
    expect(data.pages).toHaveLength(1);
    data.pages[0]?.answer.resolve({ results: [settingsOp(6)], hasMore: false });
    await flush();
    // The second watermark arrived during the first request: read again from the new cursor.
    expect(data.pages.map((page) => page.since)).toEqual([5, 6]);
    data.pages[1]?.answer.resolve({ results: [settingsOp(7)], hasMore: false });
    await flush();
    expect(queue.cursor).toBe(7);
  });

  it('stops paging when a page does not advance the cursor', async () => {
    const { queue, data } = await ready();
    const done = queue.catchUp();
    data.pages[0]?.answer.resolve({ results: [], hasMore: true });
    await done;
    expect(data.pages).toHaveLength(1);
  });

  it('retries a failed catch-up later', async () => {
    const { queue, data, events, scheduler } = await ready();
    const done = queue.catchUp();
    data.pages[0]?.answer.reject(apiError('NETWORK_ERROR'));
    await done;
    expect(eventsOf(events, 'catch-up-failed')).toHaveLength(1);
    scheduler.advance(2000);
    expect(data.pages).toHaveLength(2);
  });

  it('reloads the snapshot when catch-up answers STALE_MAP, then resends identically', async () => {
    const { queue, data, events, sent, applied } = await ready();
    queue.submit({ kind: 'node.update_text', payload: { node_id: A, text: 'kept' } });
    const body = sent[0];
    queue.observeWatermark(4000);
    data.pages[0]?.answer.reject(apiError('STALE_MAP'));
    await flush();
    expect(eventsOf(events, 'resync')).toEqual([{ type: 'resync', cause: 'STALE_MAP' }]);
    expect(queue.status).toBe('loading');
    queue.ingest(settingsOp(3999));
    queue.ingest(settingsOp(4001));
    data.snapshots[1]?.resolve(snapshot(4000));
    await flush();
    expect(queue.cursor).toBe(4001);
    expect(applied).toEqual([4001]);
    expect(sent).toEqual([body, body]);
    expect(queue.view.nodes.get(A)?.text).toBe('kept');
    // The replay is answered with the original operation, already covered by the snapshot.
    queue.ingest(textOp(3000, A, 'kept', 2, 1));
    expect(queue.pendingCount).toBe(0);
  });

  it('reloads when an operation does not fit canonical state', async () => {
    const { queue, events, data } = await ready();
    queue.ingest(textOp(6, D, 'ghost', 2));
    expect(eventsOf(events, 'resync')).toEqual([{ type: 'resync', cause: 'INCOMPATIBLE' }]);
    expect(data.snapshots).toHaveLength(2);
  });

  it('drops the answer of a catch-up that a snapshot superseded', async () => {
    const { queue, data } = await ready();
    void queue.catchUp();
    const reloading = queue.reload();
    data.snapshots[1]?.resolve(snapshot(10));
    await reloading;
    data.pages[0]?.answer.resolve({ results: [settingsOp(6)], hasMore: false });
    await flush();
    expect(queue.cursor).toBe(10);
  });

  it('starts a fresh catch-up after a snapshot even while a superseded one is running', async () => {
    const { queue, data } = await ready();
    void queue.catchUp();
    const reloading = queue.reload();
    queue.observeWatermark(12);
    data.snapshots[1]?.resolve(snapshot(10));
    await reloading;
    expect(data.pages.map((page) => page.since)).toEqual([5, 10]);
    data.pages[1]?.answer.resolve({ results: [settingsOp(11), settingsOp(12)], hasMore: false });
    data.pages[0]?.answer.resolve({ results: [settingsOp(6)], hasMore: false });
    await flush();
    expect(queue.cursor).toBe(12);
  });
});

describe('OpsQueue rejections and rebase', () => {
  it('removes a rejected intent, keeps current as context only and drops a dependent edit', async () => {
    const { queue, sent, events, data } = await ready();
    queue.submit({ kind: 'node.update_text', payload: { node_id: A, text: 'x' } });
    queue.submit({ kind: 'node.update_text', payload: { node_id: A, text: 'y' } });
    expect(queue.view.nodes.get(A)?.text).toBe('y');
    queue.reject(reject(1, { current: node(A, ROOT, 'H', { text: 'Other', version: 2 }) }));
    expect(eventsOf(events, 'rejected')).toEqual([
      expect.objectContaining({
        clientSeq: 1,
        reason: 'VERSION_CONFLICT',
        intent: { kind: 'node.update_text', payload: { node_id: A, text: 'x', prev_version: 1 } },
      }),
    ]);
    // The draft "y" was written on top of "x"; the accepted text changed, so it is not sent.
    expect(eventsOf(events, 'dropped')).toEqual([
      expect.objectContaining({ clientSeq: 2, reason: 'TEXT_CHANGED' }),
    ]);
    // Canonical rows change only through contiguous operations or a snapshot.
    expect(queue.canonical.nodes.get(A)).toMatchObject({ text: 'A', version: 1 });
    expect(eventsOf(events, 'rejected')[0]?.current).toMatchObject({ text: 'Other' });
    expect(queue.cursor).toBe(5);
    expect(queue.view.nodes.get(A)?.text).toBe('A');
    expect(queue.pendingCount).toBe(0);
    expect(sent).toHaveLength(1);
    expect(data.pages).toHaveLength(1);
  });

  it('does not let an older current overwrite newer canonical data', async () => {
    const { queue } = await ready();
    queue.ingest(textOp(6, A, 'newest', 3));
    queue.submit({
      kind: 'node.update_style',
      payload: { node_id: A, style_patch: { icon: 'flag' } },
    });
    queue.reject(
      reject(1, {
        reason: 'LIMIT_EXCEEDED',
        current: node(A, ROOT, 'H', { text: 'old', version: 2 }),
        limit: 'MAX_STYLE_BYTES',
        maximum: 4096,
      }),
    );
    expect(queue.canonical.nodes.get(A)?.text).toBe('newest');
  });

  it('does not write a newer link state from current into canonical state', async () => {
    const { queue, data } = await ready();
    queue.submit({ kind: 'link.update', payload: { link_id: L1, label: 'mine' } });
    queue.reject(
      reject(1, {
        current: { id: L1, source_id: B, target_id: C, label: 'theirs', version: 4 },
      }),
    );
    expect(queue.canonical.links.get(L1)).toMatchObject({ label: null, version: 1 });
    // The conflict is repaired through catch-up instead.
    expect(data.pages.map((page) => page.since)).toEqual([5]);
    queue.reject(reject(1));
  });

  it('drops a queued intent that no longer applies after a remote change', async () => {
    const { queue, events, sent } = await ready();
    queue.submit({ kind: 'link.delete', payload: { link_id: L1 } });
    queue.submit({
      kind: 'node.create',
      payload: { node_id: D, parent_id: C, after_id: null, text: 'under C', style: {} },
    });
    queue.ingest(
      op(6, 'node.delete', { node_id: A, base_seq: 5 }, { node_ids: [A, C], link_ids: [L1] }),
    );
    expect(eventsOf(events, 'dropped')).toEqual([
      expect.objectContaining({ clientSeq: 2, reason: 'PARENT_MISSING' }),
    ]);
    expect(queue.view.nodes.has(D)).toBe(false);
    // The sent deletion of L1 stays unresolved: only the server can settle it.
    expect(queue.pendingCount).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it('rebases a queued text edit across an unrelated version bump', async () => {
    const { queue, sent } = await ready();
    queue.submit({ kind: 'link.delete', payload: { link_id: L1 } });
    queue.submit({ kind: 'node.update_text', payload: { node_id: B, text: 'B2' } });
    queue.ingest(
      op(
        6,
        'node.update_style',
        { node_id: B, style_patch: { color: '#123456' } },
        { style: { color: '#123456' }, version: 2 },
      ),
    );
    queue.ingest(own(op(7, 'link.delete', { link_id: L1 }, {}), 1));
    expect(sent[1]).toMatchObject({ payload: { node_id: B, text: 'B2', prev_version: 2 } });
    expect(queue.view.nodes.get(B)).toMatchObject({ text: 'B2', style: { color: '#123456' } });
  });

  it('rebases a queued label edit and drops it when the accepted label changed', async () => {
    const { queue, sent, events } = await ready();
    queue.submit({ kind: 'map.update_settings', payload: { settings_patch: { theme: 'iris' } } });
    queue.submit({ kind: 'link.update', payload: { link_id: L1, label: 'mine' } });
    queue.ingest(
      op(6, 'link.update', { link_id: L1, label: 'theirs', prev_version: 1 }, { version: 2 }),
    );
    expect(eventsOf(events, 'dropped')).toEqual([
      expect.objectContaining({ clientSeq: 2, reason: 'TEXT_CHANGED' }),
    ]);
    queue.ingest(own(settingsOp(7), 1));
    expect(sent).toHaveLength(1);
  });

  it('drops a queued label edit whose link was deleted', async () => {
    const { queue, events } = await ready();
    queue.submit({ kind: 'map.update_settings', payload: { settings_patch: { theme: 'iris' } } });
    queue.submit({ kind: 'link.update', payload: { link_id: L1, label: 'mine' } });
    queue.ingest(op(6, 'link.delete', { link_id: L1 }, {}));
    expect(eventsOf(events, 'dropped')).toEqual([
      expect.objectContaining({ clientSeq: 2, reason: 'LINK_MISSING' }),
    ]);
  });

  it('drops a queued text edit whose node was deleted', async () => {
    const { queue, events } = await ready();
    queue.submit({ kind: 'map.update_settings', payload: { settings_patch: { theme: 'iris' } } });
    queue.submit({ kind: 'node.update_text', payload: { node_id: C, text: 'late' } });
    queue.ingest(
      op(6, 'node.delete', { node_id: C, base_seq: 5 }, { node_ids: [C], link_ids: [L1] }),
    );
    expect(eventsOf(events, 'dropped')).toEqual([
      expect.objectContaining({ clientSeq: 2, reason: 'NODE_MISSING' }),
    ]);
  });

  it('hides a sent edit that no longer applies but keeps it until the server answers', async () => {
    const { queue } = await ready();
    queue.submit({ kind: 'node.update_text', payload: { node_id: A, text: 'mine' } });
    queue.ingest(textOp(6, A, 'theirs', 2));
    expect(queue.view.nodes.get(A)?.text).toBe('theirs');
    expect(queue.pendingCount).toBe(1);
  });

  it('sends a deletion with the observed map version, raised only by own earlier intents', async () => {
    const { queue, sent } = await ready();
    queue.submit({
      kind: 'node.create',
      payload: { node_id: D, parent_id: A, after_id: C, text: '', style: {} },
    });
    queue.submit({ kind: 'node.delete', payload: { node_id: A } });
    expect(queue.view.nodes.has(D)).toBe(false);
    queue.ingest(
      own(
        op(
          6,
          'node.create',
          { node_id: D, parent_id: A, after_id: C, text: '', style: {} },
          { node: node(D, A, 'k'), rebalanced: [] },
        ),
        1,
      ),
    );
    expect(sent[1]).toMatchObject({ kind: 'node.delete', payload: { node_id: A, base_seq: 6 } });
  });

  it('keeps the observed base_seq when the earlier intent was rejected', async () => {
    const { queue, sent } = await ready();
    queue.submit({
      kind: 'node.update_style',
      payload: { node_id: C, style_patch: { icon: 'idea' } },
    });
    queue.submit({ kind: 'node.delete', payload: { node_id: A } });
    queue.ingest(settingsOp(6));
    queue.reject(reject(1, { reason: 'LIMIT_EXCEEDED' }));
    expect(sent[1]).toMatchObject({ payload: { node_id: A, base_seq: 5 } });
  });

  it.each(['RATE_LIMITED', 'SERVICE_UNAVAILABLE', 'INTERNAL_ERROR'] as const)(
    'resends the identical body after %s',
    async (reason) => {
      const { queue, sent, scheduler, events } = await ready();
      queue.submit({ kind: 'link.delete', payload: { link_id: L1 } });
      queue.reject(reject(1, { reason, detail: 'Too many operations; retry in 0.250 s.' }));
      expect(eventsOf(events, 'rejected')).toHaveLength(0);
      expect(queue.pendingCount).toBe(1);
      scheduler.advance(249);
      expect(sent).toHaveLength(1);
      scheduler.advance(1000);
      expect(sent).toEqual([sent[0], sent[0]]);
    },
  );

  it('reloads and resends after a STALE_MAP rejection', async () => {
    const { queue, sent, data } = await ready();
    queue.submit({ kind: 'link.delete', payload: { link_id: L1 } });
    queue.reject(reject(1, { reason: 'STALE_MAP' }));
    data.snapshots[1]?.resolve(snapshot(9));
    await flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });

  it.each(['FORBIDDEN', 'MAP_ARCHIVED'] as const)(
    'blocks writes after %s but keeps queued drafts',
    async (reason) => {
      const { queue, sent, events } = await ready();
      queue.submit({ kind: 'link.delete', payload: { link_id: L1 } });
      queue.submit({ kind: 'node.update_text', payload: { node_id: A, text: 'draft' } });
      queue.reject(reject(1, { reason }));
      expect(eventsOf(events, 'writes-blocked')).toEqual([{ type: 'writes-blocked', reason }]);
      expect(queue.canWrite).toBe(false);
      expect(queue.pendingCount).toBe(1);
      expect(sent).toHaveLength(1);
      expect(queue.submit({ kind: 'link.delete', payload: { link_id: L1 } })).toEqual({
        ok: false,
        reason: 'READ_ONLY',
      });
      queue.setWritable(true);
      expect(sent).toHaveLength(2);
    },
  );

  it('ignores rejections for other clients or unknown requests', async () => {
    const { queue, events } = await ready();
    queue.submit({ kind: 'link.delete', payload: { link_id: L1 } });
    queue.reject(reject(1, { client_id: OTHER_CLIENT }));
    queue.reject(reject(9));
    expect(events).toHaveLength(0);
    expect(queue.pendingCount).toBe(1);
  });

  it('resends after an uncorrelated rate-limit error, ignoring other errors', async () => {
    const { queue, sent, scheduler } = await ready();
    queue.submit({ kind: 'link.delete', payload: { link_id: L1 } });
    queue.transientError('INVALID_PAYLOAD', 'A frame must be a JSON object.');
    scheduler.advance(5000);
    expect(sent).toHaveLength(1);
    queue.transientError('RATE_LIMITED', 'Too many frames.');
    scheduler.advance(1000);
    expect(sent).toHaveLength(2);
    queue.transientError('SERVICE_UNAVAILABLE', 'Try again.');
    scheduler.advance(1000);
    expect(sent).toHaveLength(3);
  });
});

describe('OpsQueue reconnect', () => {
  it('catches up before resending unresolved submissions identically', async () => {
    const { queue, sent, data } = await ready();
    queue.submit({ kind: 'link.delete', payload: { link_id: L1 } });
    queue.connectionLost();
    queue.submit({ kind: 'node.update_text', payload: { node_id: A, text: 'offline' } });
    const reopened = queue.connectionOpened(6);
    expect(data.pages.map((page) => page.since)).toEqual([5]);
    expect(sent).toHaveLength(1);
    data.pages[0]?.answer.resolve({ results: [settingsOp(6)], hasMore: false });
    await reopened;
    expect(sent).toEqual([sent[0], sent[0]]);
  });

  it('needs no resend when catch-up shows the own operation committed', async () => {
    const { queue, sent, data } = await ready();
    queue.submit({ kind: 'link.delete', payload: { link_id: L1 } });
    queue.submit({ kind: 'node.update_text', payload: { node_id: A, text: 'next' } });
    queue.connectionLost();
    const reopened = queue.connectionOpened(6);
    data.pages[0]?.answer.resolve({
      results: [own(op(6, 'link.delete', { link_id: L1 }, {}), 1)],
      hasMore: false,
    });
    await reopened;
    expect(sent.map((message) => message.client_seq)).toEqual([1, 2]);
  });

  it('whenIdle resolves once every intent is incorporated, and on dispose', async () => {
    const { queue } = await ready();
    await queue.whenIdle();
    queue.submit({ kind: 'map.update_settings', payload: { settings_patch: { theme: 'moss' } } });
    let idle = false;
    void queue.whenIdle().then(() => {
      idle = true;
    });
    await flush();
    expect(idle).toBe(false);
    queue.ingest(own(settingsOp(6), 1));
    await flush();
    expect(idle).toBe(true);

    queue.submit({ kind: 'map.update_settings', payload: { settings_patch: { theme: 'iris' } } });
    let released = false;
    void queue.whenIdle().then(() => {
      released = true;
    });
    queue.dispose();
    await flush();
    expect(released).toBe(true);
  });

  it('does nothing after dispose', async () => {
    const { queue, applied, changes } = await ready();
    queue.dispose();
    const before = changes();
    queue.ingest(settingsOp(6));
    queue.installSnapshot(snapshot(9));
    await queue.catchUp();
    expect(applied).toEqual([]);
    expect(changes()).toBe(before);
  });

  it('keeps canonical order of the projection consistent with the children index', async () => {
    const { queue } = await ready();
    queue.submit({ kind: 'node.move', payload: { node_id: C, parent_id: ROOT, after_id: A } });
    expect(buildChildrenIndex(queue.view.nodes).get(ROOT)).toEqual([A, C, B]);
    expect(buildChildrenIndex(queue.canonical.nodes).get(ROOT)).toEqual([A, B]);
  });
});

describe('OpsQueue review round 1', () => {
  function createUnderA(seq: number, clientSeq?: number): CanonicalOperation {
    const created = op(
      seq,
      'node.create',
      { node_id: D, parent_id: A, after_id: C, text: 'child', style: {} },
      { node: node(D, A, 'k', { text: 'child' }), rebalanced: [] },
    );
    return clientSeq === undefined ? created : own(created, clientSeq);
  }

  it('P5-W1-01 keeps the observed base_seq when another actor changed the subtree', async () => {
    const { queue, sent } = await ready();
    queue.submit({ kind: 'node.update_text', payload: { node_id: B, text: 'B2' } });
    queue.submit({ kind: 'node.delete', payload: { node_id: A } });
    // Another actor adds a child under A that this user never saw.
    queue.ingest(createUnderA(6));
    queue.ingest(textOp(7, B, 'B2', 2, 1));
    expect(sent[1]).toMatchObject({ kind: 'node.delete', payload: { node_id: A, base_seq: 5 } });
  });

  it('P5-W1-01 keeps the boundary when another actor relinked into the subtree', async () => {
    const { queue, sent } = await ready();
    queue.submit({
      kind: 'node.update_style',
      payload: { node_id: A, style_patch: { icon: 'idea' } },
    });
    queue.submit({ kind: 'node.delete', payload: { node_id: A } });
    queue.ingest(
      op(
        6,
        'link.create',
        { link_id: L2, source_id: B, target_id: A, label: null },
        { link: { id: L2, source_id: B, target_id: A, label: null, version: 1 } },
      ),
    );
    queue.ingest(
      own(
        op(
          7,
          'node.update_style',
          { node_id: A, style_patch: { icon: 'idea' } },
          { style: { icon: 'idea' }, version: 2 },
        ),
        1,
      ),
    );
    expect(sent[1]).toMatchObject({ payload: { node_id: A, base_seq: 5 } });
  });

  it('P5-W1-01 still covers own earlier changes when no foreign op touched the subtree', async () => {
    const { queue, sent } = await ready();
    queue.submit({
      kind: 'node.create',
      payload: { node_id: D, parent_id: A, after_id: C, text: 'child', style: {} },
    });
    queue.submit({ kind: 'node.delete', payload: { node_id: A } });
    // An unrelated foreign change outside the subtree.
    queue.ingest(
      op(
        6,
        'node.update_style',
        { node_id: B, style_patch: { color: '#000000' } },
        { style: { color: '#000000' }, version: 2 },
      ),
    );
    queue.ingest(createUnderA(7, 1));
    expect(sent[1]).toMatchObject({ payload: { node_id: A, base_seq: 7 } });
  });

  it('P5-W1-01 does not raise base_seq across a snapshot with unknown history', async () => {
    const { queue, sent, data } = await ready();
    queue.submit({
      kind: 'node.create',
      payload: { node_id: D, parent_id: A, after_id: C, text: 'child', style: {} },
    });
    queue.submit({ kind: 'node.delete', payload: { node_id: A } });
    const reloading = queue.reload();
    data.snapshots[1]?.resolve(
      snapshot(8, { nodes: [...snapshot().nodes, node(D, A, 'k', { text: 'child' })] }),
    );
    await reloading;
    // The identical replay answers with the original operation, covered by the snapshot.
    queue.ingest(createUnderA(6, 1));
    expect(sent.at(-1)).toMatchObject({ kind: 'node.delete', payload: { base_seq: 5 } });
  });

  it('P5-W1-06 resumes sending after overlapping pauses', async () => {
    const { queue, sent, scheduler } = await ready();
    queue.submit({ kind: 'link.delete', payload: { link_id: L1 } });
    queue.reject(
      reject(1, { reason: 'RATE_LIMITED', detail: 'Too many operations; retry in 1.000 s.' }),
    );
    scheduler.advance(100);
    queue.transientError('RATE_LIMITED', 'Too many frames; retry in 0.100 s.');
    scheduler.advance(899);
    expect(sent).toHaveLength(1);
    scheduler.advance(1);
    expect(sent).toEqual([sent[0], sent[0]]);
  });

  it('P5-W1-07 holds resends until the recovery catch-up succeeds', async () => {
    const { queue, sent, data, scheduler } = await ready();
    queue.submit({ kind: 'link.delete', payload: { link_id: L1 } });
    queue.connectionLost();
    queue.submit({ kind: 'node.update_text', payload: { node_id: A, text: 'offline' } });
    const reopened = queue.connectionOpened(6);
    data.pages[0]?.answer.reject(apiError('NETWORK_ERROR'));
    await reopened;
    expect(sent).toHaveLength(1);
    scheduler.advance(2000);
    expect(data.pages).toHaveLength(2);
    data.pages[1]?.answer.resolve({ results: [settingsOp(6)], hasMore: false });
    await flush();
    expect(sent).toEqual([sent[0], sent[0]]);
  });

  it('P5-W1-07 holds sends while a reconnect falls back to a snapshot', async () => {
    const { queue, sent, data } = await ready();
    queue.submit({ kind: 'link.delete', payload: { link_id: L1 } });
    queue.connectionLost();
    const reopened = queue.connectionOpened(9000);
    data.pages[0]?.answer.reject(apiError('STALE_MAP'));
    await reopened;
    await flush();
    expect(sent).toHaveLength(1);
    data.snapshots[1]?.resolve(snapshot(9000));
    await flush();
    expect(sent).toEqual([sent[0], sent[0]]);
  });

  it('P5-W1-09 bounds the reorder buffer and recovers through catch-up', async () => {
    const { queue, data } = await ready(5, { maxBuffered: 3 });
    queue.ingest(settingsOp(7));
    queue.ingest(settingsOp(8));
    queue.ingest(settingsOp(9));
    expect(queue.bufferedSeqs).toEqual([7, 8, 9]);
    queue.ingest(settingsOp(10));
    expect(queue.bufferedSeqs).toEqual([]);
    expect(data.pages.map((page) => page.since)).toEqual([5]);
    data.pages[0]?.answer.resolve({
      results: [6, 7, 8, 9, 10].map((seq) => settingsOp(seq)),
      hasMore: false,
    });
    await flush();
    expect(queue.cursor).toBe(10);
  });

  it('P5-W1-09 bounds the buffer while no snapshot is installed', async () => {
    const { queue, data } = setup({ maxBuffered: 2 });
    const opened = queue.connectionOpened(5);
    data.snapshots[0]?.reject(apiError('SERVICE_UNAVAILABLE'));
    await opened;
    for (const seq of [6, 7, 8]) {
      queue.ingest(settingsOp(seq));
    }
    expect(queue.bufferedSeqs.length).toBeLessThanOrEqual(2);
    const reloading = queue.reload();
    data.snapshots[1]?.resolve(snapshot(5));
    await reloading;
    // Dropped operations are recovered from the log up to the highest sequence seen.
    expect(data.pages.map((page) => page.since)).toEqual([5]);
  });
});

describe('retryDelayFrom', () => {
  it('reads the advertised delay in milliseconds', () => {
    expect(retryDelayFrom('Too many operations; retry in 0.250 s.')).toBe(250);
    expect(retryDelayFrom('Too many operations; retry in 2 s.')).toBe(2000);
    expect(retryDelayFrom('Too many frames.')).toBeNull();
  });
});
