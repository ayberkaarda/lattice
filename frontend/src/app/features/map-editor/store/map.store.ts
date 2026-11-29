import { computed, inject } from '@angular/core';
import {
  patchState,
  signalStore,
  withComputed,
  withHooks,
  withMethods,
  withProps,
  withState,
} from '@ngrx/signals';
import { Subject } from 'rxjs';

import type {
  CanonicalOperation,
  Cursor,
  HelloMessage,
  OpBroadcastMessage,
  PresenceEntry,
  SettingsPatch,
  Style,
  StylePatch,
  UndoRedoRequest,
} from '../../../core/ws/generated/messages';
import { EMPTY_DOC, type MapDoc, type NodeVM, type PresenceVM } from '../model/map-model';
import { uuidv4, uuidv7 } from './ids';
import { type EditIntent, OpsQueue, type QueueEvent, type SubmitResult } from './ops-queue';
import { buildChildrenIndex } from './ops-reducer';
import {
  type ConnectionState,
  MAP_DATA_SOURCE,
  MAP_SCHEDULER,
  MAP_TRANSPORT,
  reasonOf,
  type TransportEvent,
} from './ports';
import { UNDO_WINDOW, UndoHistory } from './undo-history';
import { ViewStateStore } from './view-state.store';

export type MapRole = HelloMessage['role'];

export type MapStatus = 'idle' | 'loading' | 'ready' | 'error';

/** Remote presence entries and cursors expire after 30 s without an observation. */
export const PRESENCE_TTL_MS = 30_000;
const PRESENCE_SWEEP_MS = 5_000;
/** Cursor updates are sent at most at 10 Hz. */
export const CURSOR_INTERVAL_MS = 100;
const MAX_PRESENCE_SELECTION = 100;
/** An undo/redo HTTP request without an answer by then is treated as uncertain. */
export const UNDO_DEADLINE_MS = 10_000;
/** Delays of the automatic identical replays of an uncertain undo/redo. */
const UNDO_REPLAY_DELAYS_MS: readonly number[] = [1000, 2000, 4000, 8000, 16000];
/** History pages read at most to rebuild undo eligibility (500 operations each). */
const MAX_HISTORY_PAGES = 20;

/** Undo/redo failures after which the request may have committed: replay it identically. */
const UNCERTAIN_UNDO_REASONS: ReadonlySet<string> = new Set([
  'NETWORK_ERROR',
  'SERVICE_UNAVAILABLE',
  'INTERNAL_ERROR',
  'RATE_LIMITED',
  'UNEXPECTED_RESPONSE',
  'TIMEOUT',
]);

/** One node of the visible tree: the inputs a layout function needs. */
export interface VisibleNode {
  readonly id: string;
  readonly parentId: string | null;
  /** Ordered visible children (empty when the node is collapsed). */
  readonly children: readonly string[];
  readonly text: string;
  readonly style: Style;
  readonly collapsed: boolean;
  /** Number of direct children hidden because the node is collapsed. */
  readonly hiddenChildren: number;
  readonly depth: number;
}

/** The tree as currently displayed, honoring the user's collapsed set. */
export interface VisibleTree {
  readonly rootId: string | null;
  /** Nodes in depth-first order, root first. */
  readonly nodes: ReadonlyMap<string, VisibleNode>;
}

/** See {@link MapStore} `undoUnresolved`. */
export interface UndoUnresolved {
  readonly action: 'undo' | 'redo';
  readonly error: unknown;
}

export interface CreateResult {
  readonly nodeId: string;
  readonly result: SubmitResult;
}

export type UndoOutcome =
  | { readonly ok: true; readonly seq: number }
  | { readonly ok: false; readonly reason: string; readonly error: unknown };

interface MapState {
  readonly mapId: string | null;
  readonly status: MapStatus;
  readonly canonical: MapDoc;
  /** Optimistic projection: canonical state plus pending intents. */
  readonly view: MapDoc;
  readonly pendingCount: number;
  readonly connectionState: ConnectionState;
  /** Close code of the last server close (4403, 4410, ...), if any. */
  readonly closeCode: number | null;
  readonly role: MapRole | null;
  readonly writesBlocked: boolean;
  readonly connectionId: string | null;
  readonly selection: ReadonlySet<string>;
  readonly editingNodeId: string | null;
  readonly presence: ReadonlyMap<string, PresenceVM>;
  readonly undoTarget: number | null;
  readonly redoTarget: number | null;
}

const initialState: MapState = {
  mapId: null,
  status: 'idle',
  canonical: EMPTY_DOC,
  view: EMPTY_DOC,
  pendingCount: 0,
  connectionState: 'idle',
  closeCode: null,
  role: null,
  writesBlocked: false,
  connectionId: null,
  selection: new Set(),
  editingNodeId: null,
  presence: new Map(),
  undoTarget: null,
  redoTarget: null,
};

interface Session {
  readonly mapId: string;
  readonly clientId: string;
  readonly queue: OpsQueue;
  history: UndoHistory;
  readonly actorId: string | null;
  /** Generation of the latest history rebuild; ops applied meanwhile are kept in `live`. */
  historyGeneration: number;
  historyLive: CanonicalOperation[] | null;
  /**
   * The outstanding undo/redo identity: set before sending, cleared once settled (answer,
   * own operation observed, or definite error). Replayed identically before anything new.
   */
  uncertainUndo: { readonly action: 'undo' | 'redo'; readonly body: UndoRedoRequest } | null;
  undoChain: Promise<unknown>;
  /** True while operation sends are held for an undo/redo (in flight or uncertain). */
  undoHeld: boolean;
  /** Automatic replays of the uncertain undo/redo made so far. */
  undoReplays: number;
  undoReplayTimer: unknown;
  unsubscribe: () => void;
  sweepTimer: unknown;
  cursorTimer: unknown;
  pendingCursor: Cursor | null | undefined;
}

function buildVisibleTree(
  nodes: ReadonlyMap<string, NodeVM>,
  index: ReadonlyMap<string | null, readonly string[]>,
  rootId: string | null,
  collapsed: ReadonlySet<string>,
): VisibleTree {
  const result = new Map<string, VisibleNode>();
  if (rootId === null) {
    return { rootId, nodes: result };
  }
  const stack: { id: string; depth: number }[] = [{ id: rootId, depth: 0 }];
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const { id, depth } = item;
    const node = nodes.get(id);
    if (node === undefined) {
      continue;
    }
    const all = index.get(id) ?? [];
    const isCollapsed = collapsed.has(id) && all.length > 0;
    const children = isCollapsed ? [] : all;
    result.set(id, {
      id,
      parentId: node.parentId,
      children,
      text: node.text,
      style: node.style,
      collapsed: isCollapsed,
      hiddenChildren: isCollapsed ? all.length : 0,
      depth,
    });
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i];
      if (child !== undefined) {
        stack.push({ id: child, depth: depth + 1 });
      }
    }
  }
  return { rootId, nodes: result };
}

function presenceFromEntry(entry: PresenceEntry, now: number, previous?: PresenceVM): PresenceVM {
  const state = entry.state;
  const hasCursor = state.cursor !== undefined;
  return {
    connectionId: entry.connection_id,
    userId: entry.user_id,
    selection: state.selection ?? [],
    editing: state.editing ?? null,
    cursor: hasCursor ? (state.cursor ?? null) : (previous?.cursor ?? null),
    seenAt: now,
    cursorSeenAt: hasCursor ? now : (previous?.cursorSeenAt ?? 0),
  };
}

/** The canonical operation carried by a broadcast (the broadcast minus its `type`). */
function stripType(message: OpBroadcastMessage): CanonicalOperation {
  return Object.fromEntries(
    Object.entries(message).filter(([key]) => key !== 'type'),
  ) as unknown as CanonicalOperation;
}

/**
 * State of the open map editor (spec 5.3): canonical state at the contiguous cursor, the
 * optimistic projection, pending intents (through {@link OpsQueue}), selection, editing,
 * connection state and presence. It talks to the socket and REST only through the ports in
 * `ports.ts`. Provide it, together with {@link ViewStateStore}, at the editor component.
 */
export const MapStore = signalStore(
  withState(initialState),
  withProps(() => ({
    _transport: inject(MAP_TRANSPORT),
    _data: inject(MAP_DATA_SOURCE),
    _scheduler: inject(MAP_SCHEDULER),
    _viewState: inject(ViewStateStore),
    _events: new Subject<QueueEvent>(),
    _undoUnresolved: new Subject<UndoUnresolved>(),
    _session: { current: null as Session | null },
  })),
  withProps(({ _events, _undoUnresolved }) => ({
    /**
     * An undo/redo whose outcome stayed unknown after bounded identical replays. Writes were
     * released; the same request is replayed on the user's next undo/redo.
     */
    undoUnresolved: _undoUnresolved.asObservable(),
    /** Dropped and rejected intents, resyncs and failures, for toasts and conflict UI. */
    events: _events.asObservable(),
  })),
  withComputed(({ view, role, writesBlocked, selection, _viewState }) => {
    const childrenIndex = computed(() => buildChildrenIndex(view().nodes));
    const rootId = computed(() => childrenIndex().get(null)?.[0] ?? null);
    const visibleTree = computed(() =>
      buildVisibleTree(view().nodes, childrenIndex(), rootId(), _viewState.collapsed()),
    );
    return {
      nodes: computed(() => view().nodes),
      links: computed(() => view().links),
      settings: computed(() => view().settings),
      rootId,
      childrenIndex,
      visibleTree,
      /** Links whose both endpoints are visible. */
      visibleLinks: computed(() => {
        const visible = visibleTree().nodes;
        return [...view().links.values()].filter(
          (link) => visible.has(link.sourceId) && visible.has(link.targetId),
        );
      }),
      /** Selected ids that still exist, in selection order. */
      selectedIds: computed(() => [...selection()].filter((id) => view().nodes.has(id))),
      canEdit: computed(() => (role() === 'owner' || role() === 'editor') && !writesBlocked()),
    };
  }),
  withMethods((store) => {
    function current(mapId?: string): Session | null {
      const session = store._session.current;
      if (session === null || (mapId !== undefined && session.mapId !== mapId)) {
        return null;
      }
      return session;
    }

    function sync(session: Session): void {
      if (store._session.current !== session) {
        return;
      }
      const queue = session.queue;
      patchState(store, {
        canonical: queue.canonical,
        view: queue.view,
        pendingCount: queue.pendingCount,
        status: queue.status,
        undoTarget: session.history.undoTarget(),
        redoTarget: session.history.redoTarget(),
      });
      const editing = store.editingNodeId();
      if (editing !== null && !queue.view.nodes.has(editing)) {
        patchState(store, { editingNodeId: null });
      }
    }

    function sendPresence(cursor?: Cursor | null): void {
      const state: { selection: string[]; editing: string | null; cursor?: Cursor | null } = {
        selection: [...store.selection()].slice(0, MAX_PRESENCE_SELECTION),
        editing: store.editingNodeId(),
      };
      if (cursor !== undefined) {
        state.cursor = cursor;
      }
      store._transport.send({ type: 'presence.update', state });
    }

    function sweepPresence(session: Session): void {
      session.sweepTimer = store._scheduler.setTimeout(() => {
        if (store._session.current !== session) {
          return;
        }
        const now = store._scheduler.now();
        let changed = false;
        const next = new Map<string, PresenceVM>();
        for (const [id, entry] of store.presence()) {
          if (now - entry.seenAt > PRESENCE_TTL_MS) {
            changed = true;
            continue;
          }
          if (entry.cursor !== null && now - entry.cursorSeenAt > PRESENCE_TTL_MS) {
            next.set(id, { ...entry, cursor: null });
            changed = true;
            continue;
          }
          next.set(id, entry);
        }
        if (changed) {
          patchState(store, { presence: next });
        }
        sweepPresence(session);
      }, PRESENCE_SWEEP_MS);
    }

    function replaceRoster(entries: readonly PresenceEntry[]): void {
      const now = store._scheduler.now();
      const own = store.connectionId();
      const previous = store.presence();
      const next = new Map<string, PresenceVM>();
      for (const entry of entries) {
        if (entry.connection_id !== own) {
          next.set(
            entry.connection_id,
            presenceFromEntry(entry, now, previous.get(entry.connection_id)),
          );
        }
      }
      patchState(store, { presence: next });
    }

    function onHello(session: Session, hello: HelloMessage): void {
      const sameConnection =
        store.connectionId() === hello.connection_id && store.connectionState() === 'open';
      patchState(store, {
        connectionId: hello.connection_id,
        role: hello.role,
        connectionState: 'open',
        closeCode: null,
      });
      replaceRoster(hello.presence);
      const writable = hello.role !== 'viewer';
      if (writable) {
        patchState(store, { writesBlocked: false });
      }
      session.queue.setWritable(writable);
      if (sameConnection) {
        // A role-change hello on the same socket: only the watermark matters.
        session.queue.observeWatermark(hello.version);
        return;
      }
      void session.queue.connectionOpened(hello.version);
    }

    function onTransport(session: Session, event: TransportEvent): void {
      if (store._session.current !== session) {
        return;
      }
      const queue = session.queue;
      switch (event.type) {
        case 'connection':
          if (event.state !== 'open') {
            patchState(store, {
              connectionState: event.state,
              closeCode: event.closeCode ?? store.closeCode(),
              presence: new Map(),
            });
            queue.connectionLost();
          }
          return;
        case 'hello':
          onHello(session, event);
          return;
        case 'op.ack':
          queue.ingest(event.op);
          return;
        case 'op.broadcast':
          queue.ingest(stripType(event));
          return;
        case 'op.reject':
          queue.reject(event);
          return;
        case 'pong':
          queue.observeWatermark(event.version);
          return;
        case 'presence.snapshot':
          replaceRoster(event.presence);
          return;
        case 'presence.update': {
          if (event.connection_id === store.connectionId()) {
            return;
          }
          const next = new Map(store.presence());
          next.set(
            event.connection_id,
            presenceFromEntry(event, store._scheduler.now(), next.get(event.connection_id)),
          );
          patchState(store, { presence: next });
          return;
        }
        case 'error':
          queue.transientError(event.reason, event.detail);
          return;
      }
    }

    function teardown(): void {
      const session = store._session.current;
      if (session === null) {
        return;
      }
      store._session.current = null;
      session.unsubscribe();
      session.queue.dispose();
      if (session.sweepTimer !== null) {
        store._scheduler.clearTimeout(session.sweepTimer);
      }
      if (session.cursorTimer !== null) {
        store._scheduler.clearTimeout(session.cursorTimer);
      }
      cancelUndoReplay(session);
      store._transport.disconnect();
    }

    function submit(edit: EditIntent): SubmitResult {
      const session = current();
      if (session === null) {
        return { ok: false, reason: 'NOT_READY' };
      }
      if (!store.canEdit()) {
        return { ok: false, reason: 'READ_ONLY' };
      }
      return session.queue.submit(edit);
    }

    function createNode(
      parentId: string,
      afterId: string | null,
      text = '',
      style: Style = {},
    ): CreateResult {
      const nodeId = uuidv7(store._scheduler.now());
      const result = submit({
        kind: 'node.create',
        payload: { node_id: nodeId, parent_id: parentId, after_id: afterId, text, style },
      });
      return { nodeId, result };
    }

    function actorOf(session: Session): string | null {
      return session.actorId ?? session.queue.actorId;
    }

    /**
     * Rebuilds undo/redo eligibility after a snapshot from `operations/?before=` pages (never
     * applied to canonical state). Operations applied meanwhile are replayed on top.
     */
    async function rebuildHistory(session: Session, version: number): Promise<void> {
      const actor = actorOf(session);
      const readPage = store._data.operationsBefore?.bind(store._data);
      if (actor === null || readPage === undefined) {
        return;
      }
      const generation = ++session.historyGeneration;
      const live: CanonicalOperation[] = [];
      session.historyLive = live;
      const fetched: CanonicalOperation[] = [];
      let before = version + 1;
      let own = 0;
      try {
        for (let page = 0; page < MAX_HISTORY_PAGES && before > 1; page += 1) {
          const result = await readPage(session.mapId, before);
          if (session.historyGeneration !== generation || current(session.mapId) !== session) {
            return;
          }
          fetched.push(...result.results);
          own += result.results.filter(
            (op) => op.actor_id === actor && op.undo_of_seq === null,
          ).length;
          const last = result.results.at(-1);
          if (!result.hasMore || last === undefined || own >= UNDO_WINDOW) {
            break;
          }
          before = last.seq;
        }
      } catch {
        // Keep the history observed live; undo answers UNDO_CONFLICT if it is out of date.
        if (session.historyGeneration === generation) {
          session.historyLive = null;
        }
        return;
      }
      const next = new UndoHistory();
      for (const op of fetched.reverse()) {
        next.observe(op, actor);
      }
      for (const op of live) {
        next.observe(op, actor);
      }
      session.history = next;
      session.historyLive = null;
      sync(session);
    }

    function holdForUndo(session: Session, held: boolean): void {
      if (session.undoHeld !== held) {
        session.undoHeld = held;
        session.queue.hold(held);
      }
    }

    function cancelUndoReplay(session: Session): void {
      if (session.undoReplayTimer !== null) {
        store._scheduler.clearTimeout(session.undoReplayTimer);
        session.undoReplayTimer = null;
      }
    }

    /** The uncertain undo/redo is settled (answer, own operation seen, or definite error). */
    function settleUndo(session: Session): void {
      session.uncertainUndo = null;
      session.undoReplays = 0;
      cancelUndoReplay(session);
      holdForUndo(session, false);
    }

    /**
     * Schedules the next identical replay of the uncertain undo/redo. Writes stay held until
     * it resolves; after the bounded replays they are released and the failure is surfaced,
     * while the identity is kept for the user's next undo/redo.
     */
    function scheduleUndoReplay(session: Session, error: unknown): void {
      cancelUndoReplay(session);
      const request = session.uncertainUndo;
      const delay = UNDO_REPLAY_DELAYS_MS[session.undoReplays];
      if (request === null) {
        return;
      }
      if (delay === undefined) {
        session.undoReplays = 0;
        holdForUndo(session, false);
        store._undoUnresolved.next({ action: request.action, error });
        return;
      }
      session.undoReplays += 1;
      session.undoReplayTimer = store._scheduler.setTimeout(() => {
        session.undoReplayTimer = null;
        if (current(session.mapId) === session && session.uncertainUndo !== null) {
          void undoOrRedo(session.uncertainUndo.action);
        }
      }, delay);
    }

    async function performUndo(session: Session, action: 'undo' | 'redo'): Promise<UndoOutcome> {
      if (current(session.mapId) !== session) {
        return { ok: false, reason: 'NOT_READY', error: null };
      }
      if (session.uncertainUndo === null) {
        // A new request picks its target once every earlier intent is settled. A replay
        // keeps its identity and target and must not wait: writes are held behind it.
        await session.queue.whenIdle();
        if (current(session.mapId) !== session) {
          return { ok: false, reason: 'NOT_READY', error: null };
        }
      }
      let request = session.uncertainUndo;
      if (request === null) {
        const target =
          action === 'undo' ? session.history.undoTarget() : session.history.redoTarget();
        if (target === null) {
          return { ok: false, reason: 'NOTHING_TO_UNDO', error: null };
        }
        request = {
          action,
          body: {
            client_id: session.clientId,
            client_seq: session.queue.allocateClientSeq(),
            expected_target_seq: target,
          },
        };
      }
      // The identity is recorded before sending, so seeing its own operation (catch-up or
      // broadcast) settles it even if the HTTP answer never comes. Operation sends wait while
      // the REST write is outstanding, keeping mutations serialized.
      session.uncertainUndo = request;
      holdForUndo(session, true);
      cancelUndoReplay(session);
      const outstanding = (): boolean =>
        current(session.mapId) === session && session.uncertainUndo === request;
      let deadline: unknown = null;
      try {
        const answer =
          request.action === 'undo'
            ? store._data.undo(session.mapId, request.body)
            : store._data.redo(session.mapId, request.body);
        // A success that arrives after the deadline is still canonical evidence: ingest it
        // (the queue drops duplicates by seq) and settle this identity if it is outstanding.
        answer.then(
          (op) => {
            if (current(session.mapId) !== session) {
              return;
            }
            session.queue.ingest(op);
            if (session.uncertainUndo === request) {
              settleUndo(session);
            }
          },
          () => undefined,
        );
        const expired = new Promise<never>((_resolve, reject) => {
          deadline = store._scheduler.setTimeout(() => {
            reject(
              Object.assign(new Error('The undo/redo request timed out.'), { reason: 'TIMEOUT' }),
            );
          }, UNDO_DEADLINE_MS);
        });
        const op = await Promise.race([answer, expired]);
        if (current(session.mapId) === session) {
          session.queue.ingest(op);
          if (session.uncertainUndo === request) {
            settleUndo(session);
          }
        }
        return { ok: true, seq: op.seq };
      } catch (error: unknown) {
        const reason = reasonOf(error) ?? 'UNEXPECTED_RESPONSE';
        if (outstanding()) {
          if (UNCERTAIN_UNDO_REASONS.has(reason)) {
            // It may have committed: replay it identically (bounded) before anything else.
            scheduleUndoReplay(session, error);
          } else {
            settleUndo(session);
          }
          void session.queue.catchUp();
        }
        return { ok: false, reason, error };
      } finally {
        if (deadline !== null) {
          store._scheduler.clearTimeout(deadline);
        }
      }
    }

    /** Runs undo/redo one at a time; an uncertain earlier request is replayed first. */
    function undoOrRedo(action: 'undo' | 'redo'): Promise<UndoOutcome> {
      const session = current();
      if (session === null) {
        return Promise.resolve({ ok: false, reason: 'NOT_READY', error: null });
      }
      const run = session.undoChain.then(() => performUndo(session, action));
      session.undoChain = run;
      return run;
    }

    return {
      /**
       * Opens `mapId`: connects the socket first, then loads the snapshot on hello (buffering
       * broadcasts meanwhile), and loads the user's view state. `actorId` (the signed-in user)
       * lets undo track operations made in other tabs; without it the actor is learned from
       * the first own acknowledgement.
       */
      open(
        mapId: string,
        options: { readonly actorId?: string; readonly clientId?: string } = {},
      ): void {
        teardown();
        patchState(store, {
          ...initialState,
          mapId,
          status: 'loading',
          connectionState: 'connecting',
        });
        const clientId = options.clientId ?? uuidv4();
        let session: Session | null = null;
        const queue = new OpsQueue({
          mapId,
          clientId,
          send: (message) => store._transport.send(message),
          data: store._data,
          scheduler: store._scheduler,
          onChange: () => {
            if (session !== null) {
              sync(session);
            }
          },
          onEvent: (event) => {
            if (event.type === 'writes-blocked') {
              patchState(store, { writesBlocked: true });
            }
            store._events.next(event);
          },
          onApplied: (op) => {
            if (session === null) {
              return;
            }
            const actor = actorOf(session);
            if (actor !== null) {
              session.history.observe(op, actor);
            }
            session.historyLive?.push(op);
            const uncertain = session.uncertainUndo;
            if (
              uncertain !== null &&
              op.client_id === uncertain.body.client_id &&
              op.client_seq === uncertain.body.client_seq
            ) {
              // The uncertain undo/redo committed (seen in catch-up or a broadcast).
              settleUndo(session);
            }
          },
          onSnapshot: (version) => {
            if (session !== null) {
              void rebuildHistory(session, version);
            }
          },
        });
        session = {
          mapId,
          clientId,
          queue,
          history: new UndoHistory(),
          actorId: options.actorId ?? null,
          historyGeneration: 0,
          historyLive: null,
          uncertainUndo: null,
          undoChain: Promise.resolve(),
          undoHeld: false,
          undoReplays: 0,
          undoReplayTimer: null,
          unsubscribe: () => undefined,
          sweepTimer: null,
          cursorTimer: null,
          pendingCursor: undefined,
        };
        const opened = session;
        store._session.current = opened;
        opened.unsubscribe = store._transport.subscribe((event) => {
          onTransport(opened, event);
        });
        sweepPresence(opened);
        store._transport.connect(mapId);
        void store._viewState.load(mapId);
      },

      /** Closes the map and forgets its state. */
      close(): void {
        teardown();
        store._viewState.reset();
        patchState(store, initialState);
      },

      /** Ordered child ids of `id` in the optimistic view. */
      childrenOf(id: string): readonly string[] {
        return store.childrenIndex().get(id) ?? [];
      },

      submit,

      /** Creates a node under `parentId` after `afterId` (`null`: first child). */
      createNode,

      /** Creates a node as the last child of `parentId`. */
      appendChild(parentId: string, text = ''): CreateResult {
        const siblings = store.childrenIndex().get(parentId) ?? [];
        return createNode(parentId, siblings.at(-1) ?? null, text);
      },

      updateText(nodeId: string, text: string): SubmitResult {
        return submit({ kind: 'node.update_text', payload: { node_id: nodeId, text } });
      },

      updateStyle(nodeId: string, stylePatch: StylePatch): SubmitResult {
        return submit({
          kind: 'node.update_style',
          payload: { node_id: nodeId, style_patch: stylePatch },
        });
      },

      moveNode(nodeId: string, parentId: string, afterId: string | null): SubmitResult {
        return submit({
          kind: 'node.move',
          payload: { node_id: nodeId, parent_id: parentId, after_id: afterId },
        });
      },

      deleteNode(nodeId: string): SubmitResult {
        const result = submit({ kind: 'node.delete', payload: { node_id: nodeId } });
        if (result.ok) {
          const view = store.view().nodes;
          patchState(store, {
            selection: new Set([...store.selection()].filter((id) => view.has(id))),
          });
        }
        return result;
      },

      createLink(
        sourceId: string,
        targetId: string,
        label: string | null = null,
      ): { readonly linkId: string; readonly result: SubmitResult } {
        const linkId = uuidv7(store._scheduler.now());
        const result = submit({
          kind: 'link.create',
          payload: { link_id: linkId, source_id: sourceId, target_id: targetId, label },
        });
        return { linkId, result };
      },

      updateLink(linkId: string, label: string | null): SubmitResult {
        return submit({ kind: 'link.update', payload: { link_id: linkId, label } });
      },

      deleteLink(linkId: string): SubmitResult {
        return submit({ kind: 'link.delete', payload: { link_id: linkId } });
      },

      updateSettings(settingsPatch: SettingsPatch): SubmitResult {
        return submit({ kind: 'map.update_settings', payload: { settings_patch: settingsPatch } });
      },

      /** Undoes the user's latest undoable operation (REST); the result also arrives as broadcast. */
      undo(): Promise<UndoOutcome> {
        return undoOrRedo('undo');
      },

      redo(): Promise<UndoOutcome> {
        return undoOrRedo('redo');
      },

      select(ids: Iterable<string>): void {
        patchState(store, { selection: new Set(ids) });
        sendPresence();
      },

      toggleSelected(id: string): void {
        const next = new Set(store.selection());
        if (!next.delete(id)) {
          next.add(id);
        }
        patchState(store, { selection: next });
        sendPresence();
      },

      clearSelection(): void {
        if (store.selection().size === 0) {
          return;
        }
        patchState(store, { selection: new Set() });
        sendPresence();
      },

      startEditing(nodeId: string): void {
        if (!store.view().nodes.has(nodeId) || !store.canEdit()) {
          return;
        }
        patchState(store, { editingNodeId: nodeId });
        sendPresence();
      },

      stopEditing(): void {
        if (store.editingNodeId() === null) {
          return;
        }
        patchState(store, { editingNodeId: null });
        sendPresence();
      },

      /** Shares the pointer position (canvas space), throttled to 10 Hz; null hides it. */
      publishCursor(cursor: Cursor | null): void {
        const session = current();
        if (session === null) {
          return;
        }
        if (session.cursorTimer !== null) {
          session.pendingCursor = cursor;
          return;
        }
        sendPresence(cursor);
        const flush = (): void => {
          session.cursorTimer = null;
          const pending = session.pendingCursor;
          session.pendingCursor = undefined;
          if (pending !== undefined && store._session.current === session) {
            sendPresence(pending);
            session.cursorTimer = store._scheduler.setTimeout(flush, CURSOR_INTERVAL_MS);
          }
        };
        session.cursorTimer = store._scheduler.setTimeout(flush, CURSOR_INTERVAL_MS);
      },

      /** Re-reads the snapshot (e.g. after the user resolved a conflict). */
      reload(): Promise<void> {
        return current()?.queue.reload() ?? Promise.resolve();
      },
    };
  }),
  withHooks((store) => ({
    onDestroy(): void {
      store.close();
      store._events.complete();
      store._undoUnresolved.complete();
    },
  })),
);

export type MapStore = InstanceType<typeof MapStore>;
