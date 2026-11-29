import type {
  CanonicalOperation,
  LinkCreatePayload,
  LinkDeletePayload,
  LinkState,
  MapUpdateSettingsPayload,
  NodeCreatePayload,
  NodeMovePayload,
  NodeState,
  NodeUpdateStylePayload,
  OpRejectMessage,
  OpSubmitMessage,
  Reason,
} from '../../../core/ws/generated/messages';
import { docFromSnapshot, EMPTY_DOC, type MapDoc, type MapSnapshot } from '../model/map-model';
import {
  applyCanonical,
  applyIntent,
  type NotApplicableReason,
  type OperationIntent,
  subtreeIds,
  writtenRows,
} from './ops-reducer';
import { type MapDataSource, reasonOf, type Scheduler } from './ports';

/**
 * A user's edit as the editor expresses it. The queue fills in the request identity and the
 * concurrency fields the protocol requires: `prev_version` for text and label updates (from
 * the row the user saw, rebased while the intent is unsent) and `base_seq` for deletions (the
 * map version the user observed when deciding).
 */
export type EditIntent =
  | { readonly kind: 'node.create'; readonly payload: NodeCreatePayload }
  | {
      readonly kind: 'node.update_text';
      readonly payload: { readonly node_id: string; readonly text: string };
    }
  | { readonly kind: 'node.update_style'; readonly payload: NodeUpdateStylePayload }
  | { readonly kind: 'node.move'; readonly payload: NodeMovePayload }
  | { readonly kind: 'node.delete'; readonly payload: { readonly node_id: string } }
  | { readonly kind: 'link.create'; readonly payload: LinkCreatePayload }
  | {
      readonly kind: 'link.update';
      readonly payload: { readonly link_id: string; readonly label: string | null };
    }
  | { readonly kind: 'link.delete'; readonly payload: LinkDeletePayload }
  | { readonly kind: 'map.update_settings'; readonly payload: MapUpdateSettingsPayload };

/** Why a queued intent was dropped before it was sent. */
export type DropReason = NotApplicableReason | 'TEXT_CHANGED';

/** Why `submit` refused an intent outright. */
export type SubmitRefusal = NotApplicableReason | 'NOT_READY' | 'READ_ONLY';

export type SubmitResult =
  | { readonly ok: true; readonly clientSeq: number }
  | { readonly ok: false; readonly reason: SubmitRefusal };

/** Events the UI surfaces to the user (toasts, conflict dialogs). */
export type QueueEvent =
  | {
      /** A queued intent no longer applies; `intent` keeps the user's draft. */
      readonly type: 'dropped';
      readonly clientSeq: number;
      readonly intent: OperationIntent;
      readonly reason: DropReason;
    }
  | {
      /** The server definitely rejected a submission; its optimistic effect was removed. */
      readonly type: 'rejected';
      readonly clientSeq: number;
      readonly intent: OperationIntent;
      readonly reason: Reason;
      readonly detail: string;
      readonly current: NodeState | LinkState | null;
      readonly limit: string | null;
      readonly maximum: number | null;
    }
  | {
      readonly type: 'resync';
      readonly cause: 'STALE_MAP' | 'INCOMPATIBLE' | 'BUFFER_OVERFLOW';
    }
  | { readonly type: 'catch-up-failed'; readonly error: unknown }
  | { readonly type: 'snapshot-failed'; readonly error: unknown }
  | { readonly type: 'writes-blocked'; readonly reason: 'FORBIDDEN' | 'MAP_ARCHIVED' };

export type QueueStatus = 'loading' | 'ready' | 'error';

export interface OpsQueueOptions {
  readonly mapId: string;
  /** Stable request namespace of this editor instance. */
  readonly clientId: string;
  /** Sends one submission; returns false when the socket could not take it. */
  readonly send: (message: OpSubmitMessage) => boolean;
  readonly data: Pick<MapDataSource, 'snapshot' | 'operationsSince'>;
  readonly scheduler: Scheduler;
  /** Called after every state change (canonical, projection, pending, status). */
  readonly onChange?: () => void;
  readonly onEvent?: (event: QueueEvent) => void;
  /** Called once for every canonical operation applied, in sequence order. */
  readonly onApplied?: (op: CanonicalOperation) => void;
  /**
   * Called when a snapshot replaces canonical state, before buffered operations above its
   * version are applied (history covered by the snapshot was not seen operation by operation).
   */
  readonly onSnapshot?: (version: number) => void;
  /** Delay before a delivery gap triggers catch-up (protocol: more than 500 ms). */
  readonly gapDelayMs?: number;
  /** Delay before a failed catch-up is retried. */
  readonly retryDelayMs?: number;
  /** Most operations held in the reorder buffer before it is dropped and recovered. */
  readonly maxBuffered?: number;
}

type EntryStatus = 'queued' | 'sent' | 'accepted';

interface Entry {
  readonly clientSeq: number;
  /** Body content; provisional (rebased) while queued, frozen once sent. */
  intent: OperationIntent;
  /** Text or label the user saw when deciding, for text/label rebase. */
  readonly base: string | null;
  /** Map version observed for a deletion decision. */
  readonly baseSeq: number;
  /** Own entries that were pending when this one was decided (their effects were visible). */
  readonly predecessors: readonly number[];
  status: EntryStatus;
  acceptedSeq: number | null;
  body: OpSubmitMessage | null;
  needsResend: boolean;
}

/** Reasons after which the local canonical state is likely stale. */
const CATCH_UP_REASONS: ReadonlySet<Reason> = new Set<Reason>([
  'VERSION_CONFLICT',
  'SUBTREE_CHANGED',
  'NODE_DELETED',
  'PARENT_DELETED',
  'INVALID_ANCHOR',
  'NOT_FOUND',
  'CYCLE',
]);

const RETRY_PATTERN = /retry in (\d+(?:\.\d+)?) s/;
const DEFAULT_RETRY_MS = 1000;
/** The server answers STALE_MAP beyond a 2,000-operation gap; buffering more is pointless. */
const DEFAULT_MAX_BUFFERED = 2000;
const MAX_CLIENT_SEQ = 2_147_483_647;

/** Delay advertised by a rate-limit detail (`retry in 0.250 s`), in milliseconds. */
export function retryDelayFrom(detail: string): number | null {
  const match = RETRY_PATTERN.exec(detail);
  if (match === null) {
    return null;
  }
  return Math.ceil(Number(match[1]) * 1000);
}

/**
 * Optimistic operation queue and canonical ingestion for one open map, following the
 * "Optimistic reconciliation algorithm" and "Canonical deduplication, ordering and
 * watermarks" sections of `ws-protocol.md`.
 *
 * - Canonical state is kept at the last contiguous `seq`; later operations wait in a
 *   seq-keyed buffer, duplicates are ignored, a gap older than 500 ms triggers catch-up.
 * - Acks, broadcasts, REST results and catch-up pages all go through {@link ingest}; local
 *   requests are matched by `(client_id, client_seq)`.
 * - The projection (`view`) is canonical state plus a replay of pending intents; it is
 *   rebuilt from canonical state after every change, never patched incrementally.
 * - Writes are serialized: one submission is outstanding at a time, so the next one is
 *   finalized against the acknowledged row versions. Sent bodies never change; after a lost
 *   connection they are resent identically.
 */
export class OpsQueue {
  private readonly options: OpsQueueOptions;
  private readonly gapDelayMs: number;
  private readonly retryDelayMs: number;
  private readonly maxBuffered: number;

  private canonicalDoc: MapDoc = EMPTY_DOC;
  /** Seq of the latest write by another client, per live row id (since `knownFrom`). */
  private readonly foreignWrites = new Map<string, number>();
  /** Foreign writes at or below this seq are unknown (covered by the last snapshot). */
  private knownFrom = 0;
  private holds = 0;
  private viewDoc: MapDoc = EMPTY_DOC;
  private loaded = false;
  private currentStatus: QueueStatus = 'loading';
  private entries: Entry[] = [];
  private readonly buffer = new Map<number, CanonicalOperation>();
  private readonly acceptedSeqs = new Map<number, number>();
  private nextClientSeq = 1;
  private watermark = 0;
  private incompatible = false;

  private connected = false;
  private recovering = false;
  private writable = true;
  private pausedUntil = 0;
  private generation = 0;
  private disposed = false;
  private ownActorId: string | null = null;

  private gapTimer: unknown = null;
  private retryTimer: unknown = null;
  private pauseTimer: unknown = null;
  private catchUpRun: Promise<void> | null = null;
  private catchUpAgain = false;
  private catchUpGeneration = -1;
  private reloadRun: Promise<void> | null = null;
  private idleWaiters: (() => void)[] = [];

  constructor(options: OpsQueueOptions) {
    this.options = options;
    this.gapDelayMs = options.gapDelayMs ?? 500;
    this.retryDelayMs = options.retryDelayMs ?? 2000;
    this.maxBuffered = options.maxBuffered ?? DEFAULT_MAX_BUFFERED;
  }

  /** Server-confirmed state at the contiguous cursor. */
  get canonical(): MapDoc {
    return this.canonicalDoc;
  }

  /** Canonical state with pending intents applied: what the editor renders. */
  get view(): MapDoc {
    return this.viewDoc;
  }

  /** Last contiguous sequence applied, or null before the first snapshot. */
  get cursor(): number | null {
    return this.loaded ? this.canonicalDoc.version : null;
  }

  get status(): QueueStatus {
    return this.currentStatus;
  }

  /** Number of intents not yet incorporated into canonical state. */
  get pendingCount(): number {
    return this.entries.length;
  }

  /** Sequences of buffered operations waiting for a gap to close. */
  get bufferedSeqs(): readonly number[] {
    return [...this.buffer.keys()].sort((a, b) => a - b);
  }

  /** The actor id learned from the first own operation, if any. */
  get actorId(): string | null {
    return this.ownActorId;
  }

  get canWrite(): boolean {
    return this.writable;
  }

  /** A fresh request identity for REST writes (undo/redo) in this queue's namespace. */
  allocateClientSeq(): number {
    const seq = this.nextClientSeq;
    this.nextClientSeq = seq >= MAX_CLIENT_SEQ ? 1 : seq + 1;
    return seq;
  }

  /** Records a local intent, applies it optimistically and sends it when its turn comes. */
  submit(edit: EditIntent): SubmitResult {
    if (!this.loaded) {
      return { ok: false, reason: 'NOT_READY' };
    }
    if (!this.writable) {
      return { ok: false, reason: 'READ_ONLY' };
    }
    const view = this.viewDoc;
    let intent: OperationIntent;
    let base: string | null = null;
    switch (edit.kind) {
      case 'node.update_text': {
        const node = view.nodes.get(edit.payload.node_id);
        if (node === undefined) {
          return { ok: false, reason: 'NODE_MISSING' };
        }
        base = node.text;
        intent = { kind: edit.kind, payload: { ...edit.payload, prev_version: node.version } };
        break;
      }
      case 'link.update': {
        const link = view.links.get(edit.payload.link_id);
        if (link === undefined) {
          return { ok: false, reason: 'LINK_MISSING' };
        }
        base = link.label;
        intent = { kind: edit.kind, payload: { ...edit.payload, prev_version: link.version } };
        break;
      }
      case 'node.delete':
        intent = {
          kind: edit.kind,
          payload: { node_id: edit.payload.node_id, base_seq: this.canonicalDoc.version },
        };
        break;
      default:
        intent = edit;
    }
    const applied = applyIntent(view, intent);
    if (!applied.ok) {
      return { ok: false, reason: applied.reason };
    }
    const entry: Entry = {
      clientSeq: this.allocateClientSeq(),
      intent,
      base,
      baseSeq: this.canonicalDoc.version,
      predecessors: this.entries.map((other) => other.clientSeq),
      status: 'queued',
      acceptedSeq: null,
      body: null,
      needsResend: false,
    };
    this.entries.push(entry);
    this.finish();
    return { ok: true, clientSeq: entry.clientSeq };
  }

  /** Feeds one canonical operation (ack, broadcast, REST result or catch-up row). */
  ingest(op: CanonicalOperation): void {
    if (this.disposed) {
      return;
    }
    this.ingestOne(op);
    this.finish();
  }

  /** Handles an `op.reject` for one of this queue's submissions. */
  reject(message: OpRejectMessage): void {
    if (this.disposed || message.client_id !== this.options.clientId) {
      return;
    }
    const entry = this.entries.find(
      (candidate) => candidate.clientSeq === message.client_seq && candidate.status === 'sent',
    );
    if (entry === undefined) {
      return;
    }
    switch (message.reason) {
      case 'RATE_LIMITED':
        entry.needsResend = true;
        this.pauseFor(retryDelayFrom(message.detail) ?? DEFAULT_RETRY_MS);
        return;
      case 'SERVICE_UNAVAILABLE':
      case 'INTERNAL_ERROR':
        entry.needsResend = true;
        this.pauseFor(DEFAULT_RETRY_MS);
        return;
      case 'STALE_MAP':
        entry.needsResend = true;
        this.emit({ type: 'resync', cause: 'STALE_MAP' });
        void this.reload();
        return;
      default:
        break;
    }
    this.entries = this.entries.filter((candidate) => candidate !== entry);
    // `current` is conflict context only: canonical rows change through contiguous operations
    // or a snapshot, never from a rejection (it carries no sequence).
    const current = message.current ?? null;
    this.emit({
      type: 'rejected',
      clientSeq: entry.clientSeq,
      intent: entry.intent,
      reason: message.reason,
      detail: message.detail,
      current,
      limit: message.limit ?? null,
      maximum: message.maximum ?? null,
    });
    if (message.reason === 'FORBIDDEN' || message.reason === 'MAP_ARCHIVED') {
      this.writable = false;
      this.emit({ type: 'writes-blocked', reason: message.reason });
    }
    if (CATCH_UP_REASONS.has(message.reason)) {
      void this.catchUp();
    }
    this.finish();
  }

  /**
   * An uncorrelated socket `error`. A rate-limit or availability refusal may have swallowed
   * the outstanding submission, so it is resent identically after a pause (a replay of an
   * accepted request is harmless).
   */
  transientError(reason: Reason, detail: string): void {
    if (reason !== 'RATE_LIMITED' && reason !== 'SERVICE_UNAVAILABLE') {
      return;
    }
    const inFlight = this.entries.find((entry) => entry.status === 'sent');
    if (inFlight !== undefined) {
      inFlight.needsResend = true;
    }
    this.pauseFor(retryDelayFrom(detail) ?? DEFAULT_RETRY_MS);
  }

  /** A hello/pong watermark: catch up immediately when it is ahead of the cursor. */
  observeWatermark(version: number): void {
    this.watermark = Math.max(this.watermark, version);
    if (this.loaded && version > this.canonicalDoc.version) {
      void this.catchUp();
    }
  }

  /**
   * The socket is open (hello received). The first time this loads the snapshot (the socket
   * was opened first, so broadcasts are already buffered); afterwards it catches up from the
   * contiguous cursor and then resends unresolved submissions identically.
   */
  async connectionOpened(version: number): Promise<void> {
    this.connected = true;
    this.watermark = Math.max(this.watermark, version);
    if (!this.loaded) {
      await this.reload();
      return;
    }
    this.markSentForResend();
    // Sending stays blocked until a catch-up completes or a snapshot is installed; a failed
    // recovery read keeps the barrier while it is retried.
    this.recovering = true;
    await this.catchUp();
    this.finish();
  }

  /** The socket closed or is reconnecting: outstanding submissions become uncertain. */
  connectionLost(): void {
    this.connected = false;
    this.markSentForResend();
    this.notify();
  }

  /**
   * Holds (`true`) or releases (`false`) operation sends, e.g. while a REST undo/redo is in
   * flight, so mutations stay serialized. Holds nest.
   */
  hold(held: boolean): void {
    this.holds = Math.max(0, this.holds + (held ? 1 : -1));
    if (!held) {
      this.finish();
    }
  }

  /** Allows or blocks sending (e.g. after a role change); queued intents are kept. */
  setWritable(writable: boolean): void {
    this.writable = writable;
    this.finish();
  }

  /**
   * Fetches `operations/?since=cursor` pages until caught up. Overlapping calls are coalesced;
   * `STALE_MAP` replaces canonical state with a fresh snapshot.
   */
  catchUp(): Promise<void> {
    if (!this.loaded || this.disposed) {
      return Promise.resolve();
    }
    if (this.catchUpRun !== null && this.catchUpGeneration === this.generation) {
      this.catchUpAgain = true;
      return this.catchUpRun;
    }
    // A run started before a snapshot install discards its answer; start a fresh one.
    this.cancelTimer('retryTimer');
    this.catchUpGeneration = this.generation;
    this.catchUpAgain = false;
    const run: Promise<void> = this.runCatchUp().finally(() => {
      if (this.catchUpRun === run) {
        this.catchUpRun = null;
      }
    });
    this.catchUpRun = run;
    return run;
  }

  /** Replaces canonical state with a fresh snapshot, then rebases pending intents. */
  reload(): Promise<void> {
    if (this.reloadRun !== null) {
      return this.reloadRun;
    }
    const run = this.runReload().finally(() => {
      this.reloadRun = null;
    });
    this.reloadRun = run;
    return run;
  }

  /** Installs a snapshot read after the socket was opened (see "Snapshot/socket race"). */
  installSnapshot(snapshot: MapSnapshot): void {
    if (this.disposed) {
      return;
    }
    this.generation += 1;
    this.canonicalDoc = docFromSnapshot(snapshot);
    this.loaded = true;
    this.currentStatus = 'ready';
    this.recovering = false;
    this.foreignWrites.clear();
    this.knownFrom = this.canonicalDoc.version;
    this.options.onSnapshot?.(this.canonicalDoc.version);
    for (const seq of [...this.buffer.keys()]) {
      if (seq <= this.canonicalDoc.version) {
        this.buffer.delete(seq);
      }
    }
    this.drain();
    // A snapshot has no submission identities: uncertain requests are resolved by replay.
    this.markSentForResend();
    this.finish();
    if (this.watermark > this.canonicalDoc.version) {
      void this.catchUp();
    }
  }

  /** Resolves once no intent is pending (used before undo/redo pick their target). */
  whenIdle(): Promise<void> {
    if (this.entries.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  dispose(): void {
    this.disposed = true;
    this.generation += 1;
    this.cancelTimer('gapTimer');
    this.cancelTimer('retryTimer');
    this.cancelTimer('pauseTimer');
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  // --- ingestion -------------------------------------------------------------------------

  private ingestOne(op: CanonicalOperation): void {
    this.matchOwn(op);
    if (this.loaded) {
      const cursor = this.canonicalDoc.version;
      if (op.seq <= cursor) {
        return;
      }
      if (op.seq === cursor + 1) {
        if (this.applyOne(op)) {
          this.drain();
        }
        return;
      }
    }
    if (!this.buffer.has(op.seq)) {
      this.buffer.set(op.seq, op);
      if (this.buffer.size > this.maxBuffered) {
        this.overflow();
      }
    }
  }

  /**
   * The reorder buffer is full (a lost operation and no recovery yet): drop it and recover
   * from the log up to the highest sequence seen. Unresolved submissions are kept.
   */
  private overflow(): void {
    const highest = Math.max(...this.buffer.keys());
    this.buffer.clear();
    this.watermark = Math.max(this.watermark, highest);
    this.emit({ type: 'resync', cause: 'BUFFER_OVERFLOW' });
    if (this.loaded) {
      void this.catchUp();
    }
  }

  private matchOwn(op: CanonicalOperation): void {
    if (op.client_id !== this.options.clientId || op.client_seq === null) {
      return;
    }
    this.ownActorId ??= op.actor_id;
    const entry = this.entries.find(
      (candidate) => candidate.clientSeq === op.client_seq && candidate.status === 'sent',
    );
    if (entry !== undefined) {
      entry.status = 'accepted';
      entry.acceptedSeq = op.seq;
      entry.needsResend = false;
      this.acceptedSeqs.set(entry.clientSeq, op.seq);
    }
  }

  private applyOne(op: CanonicalOperation): boolean {
    const result = applyCanonical(this.canonicalDoc, op);
    if (!result.ok) {
      this.incompatible = true;
      return false;
    }
    this.canonicalDoc = result.doc;
    if (op.client_id !== this.options.clientId) {
      for (const id of writtenRows(op)) {
        this.foreignWrites.set(id, op.seq);
      }
    }
    this.options.onApplied?.(op);
    return true;
  }

  private drain(): void {
    for (;;) {
      const next = this.buffer.get(this.canonicalDoc.version + 1);
      if (next === undefined) {
        break;
      }
      this.buffer.delete(next.seq);
      if (!this.applyOne(next)) {
        break;
      }
    }
    for (const seq of [...this.buffer.keys()]) {
      if (seq <= this.canonicalDoc.version) {
        this.buffer.delete(seq);
      }
    }
  }

  /**
   * True when another client wrote a live row of the current subtree of `nodeId` (or a live
   * link touching it) after `afterSeq`, or when that cannot be known because a snapshot
   * covers the range.
   */
  private foreignChangeInSubtree(nodeId: string, afterSeq: number): boolean {
    if (afterSeq < this.knownFrom) {
      return true;
    }
    const subtree = new Set(subtreeIds(this.canonicalDoc.nodes, nodeId));
    for (const id of subtree) {
      if ((this.foreignWrites.get(id) ?? 0) > afterSeq) {
        return true;
      }
    }
    for (const link of this.canonicalDoc.links.values()) {
      if (
        (subtree.has(link.sourceId) || subtree.has(link.targetId)) &&
        (this.foreignWrites.get(link.id) ?? 0) > afterSeq
      ) {
        return true;
      }
    }
    return false;
  }

  // --- projection ------------------------------------------------------------------------

  /** Settles incorporated entries, rebuilds the projection, sends, and notifies. */
  private finish(): void {
    if (this.disposed) {
      return;
    }
    if (this.incompatible) {
      this.incompatible = false;
      this.emit({ type: 'resync', cause: 'INCOMPATIBLE' });
      void this.reload();
    }
    if (this.loaded) {
      const cursor = this.canonicalDoc.version;
      this.entries = this.entries.filter(
        (entry) =>
          !(
            entry.status === 'accepted' &&
            entry.acceptedSeq !== null &&
            entry.acceptedSeq <= cursor
          ),
      );
    }
    this.rebuild();
    this.updateGapTimer();
    this.pump();
    this.notify();
  }

  private rebuild(): void {
    let doc = this.canonicalDoc;
    const kept: Entry[] = [];
    for (const entry of this.entries) {
      if (entry.status !== 'queued') {
        // Sent bodies are fixed; an effect that no longer applies is hidden until resolved.
        const applied = applyIntent(doc, entry.intent);
        if (applied.ok) {
          doc = applied.doc;
        }
        kept.push(entry);
        continue;
      }
      const rebased = this.rebase(entry, doc);
      const applied = typeof rebased === 'string' ? rebased : applyIntent(doc, rebased);
      if (typeof applied === 'string' || !applied.ok) {
        const reason = typeof applied === 'string' ? applied : applied.reason;
        this.emit({ type: 'dropped', clientSeq: entry.clientSeq, intent: entry.intent, reason });
        continue;
      }
      entry.intent = rebased as OperationIntent;
      doc = applied.doc;
      kept.push(entry);
    }
    this.entries = kept;
    this.viewDoc = doc;
    this.pruneAcceptedSeqs();
  }

  /** Recomputes an unsent intent against the state it will be applied to. */
  private rebase(entry: Entry, doc: MapDoc): OperationIntent | DropReason {
    const intent = entry.intent;
    switch (intent.kind) {
      case 'node.update_text': {
        const node = doc.nodes.get(intent.payload.node_id);
        if (node === undefined) {
          return 'NODE_MISSING';
        }
        if (node.text !== entry.base) {
          return 'TEXT_CHANGED';
        }
        return { kind: intent.kind, payload: { ...intent.payload, prev_version: node.version } };
      }
      case 'link.update': {
        const link = doc.links.get(intent.payload.link_id);
        if (link === undefined) {
          return 'LINK_MISSING';
        }
        if (link.label !== entry.base) {
          return 'TEXT_CHANGED';
        }
        return { kind: intent.kind, payload: { ...intent.payload, prev_version: link.version } };
      }
      case 'node.delete': {
        // `base_seq` is the map version the user observed. It is raised over the user's own
        // earlier intents (whose effects were visible when deciding) only when no other client
        // changed the subtree since; otherwise the server's SUBTREE_CHANGED must protect it.
        let raised = entry.baseSeq;
        for (const predecessor of entry.predecessors) {
          raised = Math.max(raised, this.acceptedSeqs.get(predecessor) ?? 0);
        }
        raised = Math.min(raised, this.canonicalDoc.version);
        const baseSeq =
          raised > entry.baseSeq &&
          !this.foreignChangeInSubtree(intent.payload.node_id, entry.baseSeq)
            ? raised
            : entry.baseSeq;
        return { kind: intent.kind, payload: { ...intent.payload, base_seq: baseSeq } };
      }
      default:
        return intent;
    }
  }

  private pruneAcceptedSeqs(): void {
    const referenced = new Set<number>();
    for (const entry of this.entries) {
      for (const predecessor of entry.predecessors) {
        referenced.add(predecessor);
      }
    }
    for (const clientSeq of [...this.acceptedSeqs.keys()]) {
      if (!referenced.has(clientSeq)) {
        this.acceptedSeqs.delete(clientSeq);
      }
    }
  }

  // --- sending ---------------------------------------------------------------------------

  private canSend(): boolean {
    return (
      this.loaded &&
      this.connected &&
      this.writable &&
      !this.recovering &&
      this.holds === 0 &&
      !this.disposed &&
      this.options.scheduler.now() >= this.pausedUntil
    );
  }

  private pump(): void {
    if (!this.canSend()) {
      return;
    }
    const head = this.entries[0];
    if (head === undefined) {
      return;
    }
    if (head.status === 'accepted') {
      // Wait until its effect is incorporated so the next body uses confirmed versions.
      return;
    }
    if (head.status === 'sent') {
      if (head.needsResend && head.body !== null && this.options.send(head.body)) {
        head.needsResend = false;
      }
      return;
    }
    const body = {
      type: 'op.submit',
      client_id: this.options.clientId,
      client_seq: head.clientSeq,
      ...head.intent,
    } as OpSubmitMessage;
    if (this.options.send(body)) {
      head.body = body;
      head.status = 'sent';
    }
  }

  private markSentForResend(): void {
    for (const entry of this.entries) {
      if (entry.status === 'sent') {
        entry.needsResend = true;
      }
    }
  }

  private pauseFor(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, this.options.scheduler.now() + ms);
    this.schedulePauseEnd();
    this.notify();
  }

  /** Wakes up exactly when the (longest) pause ends, rechecking the deadline on wake-up. */
  private schedulePauseEnd(): void {
    this.cancelTimer('pauseTimer');
    const delay = Math.max(0, this.pausedUntil - this.options.scheduler.now());
    this.pauseTimer = this.options.scheduler.setTimeout(() => {
      this.pauseTimer = null;
      if (this.options.scheduler.now() < this.pausedUntil) {
        this.schedulePauseEnd();
        return;
      }
      this.finish();
    }, delay);
  }

  // --- recovery --------------------------------------------------------------------------

  private async runCatchUp(): Promise<void> {
    const generation = this.generation;
    try {
      do {
        this.catchUpAgain = false;
        for (;;) {
          const since = this.canonicalDoc.version;
          const page = await this.options.data.operationsSince(this.options.mapId, since);
          if (generation !== this.generation || this.disposed) {
            return;
          }
          for (const op of page.results) {
            this.ingestOne(op);
          }
          this.finish();
          if (!this.loaded || !page.hasMore || this.canonicalDoc.version <= since) {
            break;
          }
        }
      } while (this.rerunRequested() && this.loaded);
      if (this.loaded && this.recovering) {
        // Recovery after a reconnect is complete: unresolved submissions may be resent.
        this.recovering = false;
        this.finish();
      }
    } catch (error: unknown) {
      if (generation !== this.generation || this.disposed) {
        return;
      }
      if (reasonOf(error) === 'STALE_MAP') {
        this.emit({ type: 'resync', cause: 'STALE_MAP' });
        void this.reload();
        return;
      }
      this.emit({ type: 'catch-up-failed', error });
      this.cancelTimer('retryTimer');
      this.retryTimer = this.options.scheduler.setTimeout(() => {
        this.retryTimer = null;
        void this.catchUp();
      }, this.retryDelayMs);
    }
  }

  /** True when another catch-up was requested while a page was in flight. */
  private rerunRequested(): boolean {
    return this.catchUpAgain;
  }

  private async runReload(): Promise<void> {
    this.generation += 1;
    this.loaded = false;
    this.currentStatus = 'loading';
    this.cancelTimer('gapTimer');
    this.notify();
    try {
      const snapshot = await this.options.data.snapshot(this.options.mapId);
      if (!this.disposed) {
        this.installSnapshot(snapshot);
      }
    } catch (error: unknown) {
      if (this.disposed) {
        return;
      }
      this.currentStatus = 'error';
      this.emit({ type: 'snapshot-failed', error });
      this.notify();
    }
  }

  private updateGapTimer(): void {
    const hasGap = this.loaded && this.buffer.size > 0;
    if (!hasGap) {
      this.cancelTimer('gapTimer');
      return;
    }
    if (this.gapTimer !== null) {
      // Later reordered arrivals do not restart the timer.
      return;
    }
    this.gapTimer = this.options.scheduler.setTimeout(() => {
      this.gapTimer = null;
      void this.catchUp();
    }, this.gapDelayMs);
  }

  private cancelTimer(name: 'gapTimer' | 'retryTimer' | 'pauseTimer'): void {
    const handle = this[name];
    if (handle !== null) {
      this.options.scheduler.clearTimeout(handle);
      this[name] = null;
    }
  }

  private emit(event: QueueEvent): void {
    this.options.onEvent?.(event);
  }

  private notify(): void {
    if (this.entries.length === 0 && this.idleWaiters.length > 0) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
    this.options.onChange?.();
  }
}
