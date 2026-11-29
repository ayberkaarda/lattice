import type {
  CanonicalOperation,
  LinkState,
  NodeState,
} from '../../../../core/ws/generated/messages';
import type { MapSnapshot } from '../../model/map-model';
import type {
  MapDataSource,
  MapTransport,
  OperationsPage,
  OutboundMessage,
  Scheduler,
  TransportEvent,
  ViewStateDataSource,
} from '../ports';

/** Readable fixed ids for tests. */
export const MAP_ID = '01900000-0000-7000-8000-000000000001';
export const ROOT = '01900000-0000-7000-8000-0000000000a0';
export const A = '01900000-0000-7000-8000-0000000000a1';
export const B = '01900000-0000-7000-8000-0000000000a2';
export const C = '01900000-0000-7000-8000-0000000000a3';
export const D = '01900000-0000-7000-8000-0000000000a4';
export const L1 = '01900000-0000-7000-8000-0000000000b1';
export const L2 = '01900000-0000-7000-8000-0000000000b2';
export const ME = '01900000-0000-7000-8000-0000000000c1';
export const OTHER = '01900000-0000-7000-8000-0000000000c2';
export const CLIENT = '01900000-0000-7000-8000-0000000000d1';
export const OTHER_CLIENT = '01900000-0000-7000-8000-0000000000d2';

export function node(
  id: string,
  parentId: string | null,
  position: string,
  overrides: Partial<NodeState> = {},
): NodeState {
  return { id, parent_id: parentId, position, text: '', style: {}, version: 1, ...overrides };
}

export function link(
  id: string,
  sourceId: string,
  targetId: string,
  overrides: Partial<LinkState> = {},
): LinkState {
  return { id, source_id: sourceId, target_id: targetId, label: null, version: 1, ...overrides };
}

/** Root with children A ('H') and B ('V'); A has child C ('V'); link L1 from B to C. */
export function snapshot(version = 5, overrides: Partial<MapSnapshot> = {}): MapSnapshot {
  return {
    map_id: MAP_ID,
    version,
    settings: {},
    nodes: [
      node(ROOT, null, 'V', { text: 'Root' }),
      node(A, ROOT, 'H', { text: 'A' }),
      node(B, ROOT, 'V', { text: 'B' }),
      node(C, A, 'V', { text: 'C' }),
    ],
    links: [link(L1, B, C)],
    ...overrides,
  };
}

type Meta = Pick<
  CanonicalOperation,
  'seq' | 'actor_id' | 'client_id' | 'client_seq' | 'undo_of_seq' | 'redo_of_seq' | 'created_at'
>;

/** Commit time of fixture operations unless a test sets its own. */
export const OP_TIME = '2026-11-29T10:00:00.000000Z';

/** Builds a canonical operation with default metadata (another actor, no identity). */
export function op<K extends CanonicalOperation['kind']>(
  seq: number,
  kind: K,
  payload: Extract<CanonicalOperation, { kind: K }>['payload'],
  result: Extract<CanonicalOperation, { kind: K }>['result'],
  meta: Partial<Meta> = {},
): CanonicalOperation {
  return {
    seq,
    actor_id: OTHER,
    client_id: OTHER_CLIENT,
    client_seq: seq,
    undo_of_seq: null,
    redo_of_seq: null,
    created_at: OP_TIME,
    kind,
    payload,
    result,
    ...meta,
  } as CanonicalOperation;
}

/** A settings operation: the simplest canonical op for sequencing tests. */
export function settingsOp(seq: number, meta: Partial<Meta> = {}): CanonicalOperation {
  return op(
    seq,
    'map.update_settings',
    { settings_patch: { theme: 'moss' } },
    { settings: { theme: 'moss' } },
    meta,
  );
}

interface Timer {
  readonly id: number;
  readonly at: number;
  readonly callback: () => void;
}

/** Manual clock: timers run only when the test advances time. */
export class FakeScheduler implements Scheduler {
  time = 1_700_000_000_000;
  private timers: Timer[] = [];
  private nextId = 1;

  now(): number {
    return this.time;
  }

  setTimeout(callback: () => void, ms: number): unknown {
    const timer = { id: this.nextId++, at: this.time + ms, callback };
    this.timers.push(timer);
    return timer.id;
  }

  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer.id !== handle);
  }

  get pending(): number {
    return this.timers.length;
  }

  /** Advances the clock, running due timers in order (including ones they schedule). */
  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (due === undefined) {
        break;
      }
      this.timers = this.timers.filter((timer) => timer !== due);
      this.time = Math.max(this.time, due.at);
      due.callback();
    }
    this.time = target;
  }
}

/** A promise whose resolution the test controls. */
export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets pending promise callbacks run. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

/** An error shaped like an `ApiError`. */
export function apiError(reason: string): Error & { reason: string } {
  return Object.assign(new Error(reason), { reason });
}

/** Records REST calls; each call waits for the test to answer it. */
export class FakeDataSource implements MapDataSource, ViewStateDataSource {
  readonly snapshots: Deferred<MapSnapshot>[] = [];
  readonly pages: { since: number; answer: Deferred<OperationsPage> }[] = [];
  readonly undos: { body: unknown; answer: Deferred<CanonicalOperation> }[] = [];
  readonly redos: { body: unknown; answer: Deferred<CanonicalOperation> }[] = [];
  readonly collapsedCalls: Deferred<readonly string[]>[] = [];
  readonly writes: { nodeId: string; collapsed: boolean; answer: Deferred<undefined> }[] = [];

  snapshot(): Promise<MapSnapshot> {
    const answer = deferred<MapSnapshot>();
    this.snapshots.push(answer);
    return answer.promise;
  }

  operationsSince(_mapId: string, since: number): Promise<OperationsPage> {
    const answer = deferred<OperationsPage>();
    this.pages.push({ since, answer });
    return answer.promise;
  }

  readonly history: { before: number; answer: Deferred<OperationsPage> }[] = [];

  operationsBefore(_mapId: string, before: number): Promise<OperationsPage> {
    const answer = deferred<OperationsPage>();
    this.history.push({ before, answer });
    return answer.promise;
  }

  undo(_mapId: string, body: unknown): Promise<CanonicalOperation> {
    const answer = deferred<CanonicalOperation>();
    this.undos.push({ body, answer });
    return answer.promise;
  }

  redo(_mapId: string, body: unknown): Promise<CanonicalOperation> {
    const answer = deferred<CanonicalOperation>();
    this.redos.push({ body, answer });
    return answer.promise;
  }

  collapsed(): Promise<readonly string[]> {
    const answer = deferred<readonly string[]>();
    this.collapsedCalls.push(answer);
    return answer.promise;
  }

  async setCollapsed(_mapId: string, nodeId: string, collapsed: boolean): Promise<void> {
    const answer = deferred<undefined>();
    this.writes.push({ nodeId, collapsed, answer });
    await answer.promise;
  }
}

/** Socket stand-in: records sends and lets the test emit events. */
export class FakeTransport implements MapTransport {
  readonly sent: OutboundMessage[] = [];
  connected: string | null = null;
  disconnects = 0;
  open = true;
  private listeners: ((event: TransportEvent) => void)[] = [];

  connect(mapId: string): void {
    this.connected = mapId;
  }

  disconnect(): void {
    this.connected = null;
    this.disconnects += 1;
  }

  send(message: OutboundMessage): boolean {
    if (!this.open) {
      return false;
    }
    this.sent.push(message);
    return true;
  }

  subscribe(listener: (event: TransportEvent) => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((candidate) => candidate !== listener);
    };
  }

  emit(event: TransportEvent): void {
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }

  get listenerCount(): number {
    return this.listeners.length;
  }

  submissions(): OutboundMessage[] {
    return this.sent.filter((message) => message.type === 'op.submit');
  }
}
