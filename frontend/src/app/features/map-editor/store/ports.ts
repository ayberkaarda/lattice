import { InjectionToken } from '@angular/core';

import type {
  CanonicalOperation,
  ErrorMessage,
  HelloMessage,
  OpAckMessage,
  OpBroadcastMessage,
  OpRejectMessage,
  OpSubmitMessage,
  PongMessage,
  PresenceBroadcastMessage,
  PresenceSnapshotMessage,
  PresenceUpdateMessage,
  UndoRedoRequest,
} from '../../../core/ws/generated/messages';
import type { MapSnapshot } from '../model/map-model';

/**
 * Ports through which the map editor state talks to the outside world. The store never uses
 * the socket service or HTTP clients directly; an adapter implements these interfaces.
 */

/** Lifecycle of the realtime connection as the editor needs it. */
export type ConnectionState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

/** A validated server message from the socket. */
export type InboundMessage =
  | HelloMessage
  | OpAckMessage
  | OpBroadcastMessage
  | OpRejectMessage
  | PresenceSnapshotMessage
  | PresenceBroadcastMessage
  | PongMessage
  | ErrorMessage;

/** A change of connection state; `closeCode` is set when the server closed the socket. */
export interface ConnectionEvent {
  readonly type: 'connection';
  readonly state: ConnectionState;
  readonly closeCode?: number;
}

export type TransportEvent = InboundMessage | ConnectionEvent;

/** Messages the editor sends over the socket. */
export type OutboundMessage = OpSubmitMessage | PresenceUpdateMessage;

/**
 * Realtime transport for one map at a time. `hello` marks a (re)opened connection; every
 * `connection` event with a state other than `open` means unsent or unacknowledged traffic
 * may be lost.
 */
export interface MapTransport {
  /** Opens the socket for `mapId` (closing any other map first). */
  connect(mapId: string): void;
  disconnect(): void;
  /** Sends a message if the socket is open; returns false when it was not sent. */
  send(message: OutboundMessage): boolean;
  /** Registers a listener for inbound messages and lifecycle events; returns the unsubscribe. */
  subscribe(listener: (event: TransportEvent) => void): () => void;
}

/** One ascending page of `operations/?since=`. */
export interface OperationsPage {
  readonly results: readonly CanonicalOperation[];
  /** True when the server announced another page (`next` was not null). */
  readonly hasMore: boolean;
}

/**
 * REST reads and the REST-only writes of the editor. Rejections are thrown as errors carrying
 * a `reason` member (an `ApiError`); `STALE_MAP` from `operationsSince` triggers a reload.
 */
export interface MapDataSource {
  snapshot(mapId: string): Promise<MapSnapshot>;
  operationsSince(mapId: string, since: number): Promise<OperationsPage>;
  /**
   * One descending page of `operations/?before=` (history). Used only to rebuild undo/redo
   * eligibility after a snapshot load; rows are never applied to canonical state. Optional:
   * without it, undo starts from the operations seen in this session.
   */
  operationsBefore?(mapId: string, before: number): Promise<OperationsPage>;
  undo(mapId: string, body: UndoRedoRequest): Promise<CanonicalOperation>;
  redo(mapId: string, body: UndoRedoRequest): Promise<CanonicalOperation>;
}

/** The caller's personal view state (collapsed nodes) of a map. */
export interface ViewStateDataSource {
  collapsed(mapId: string): Promise<readonly string[]>;
  setCollapsed(mapId: string, nodeId: string, collapsed: boolean): Promise<void>;
}

/** Timer functions, injectable so tests can use fake timers. */
export interface Scheduler {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const browserScheduler: Scheduler = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export const MAP_TRANSPORT = new InjectionToken<MapTransport>('MAP_TRANSPORT');
export const MAP_DATA_SOURCE = new InjectionToken<MapDataSource>('MAP_DATA_SOURCE');
export const VIEW_STATE_DATA_SOURCE = new InjectionToken<ViewStateDataSource>(
  'VIEW_STATE_DATA_SOURCE',
);
export const MAP_SCHEDULER = new InjectionToken<Scheduler>('MAP_SCHEDULER', {
  providedIn: 'root',
  factory: () => browserScheduler,
});

/** Reads the `reason` member of a thrown error, if it has one. */
export function reasonOf(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'reason' in error) {
    const reason = error.reason;
    return typeof reason === 'string' ? reason : null;
  }
  return null;
}
