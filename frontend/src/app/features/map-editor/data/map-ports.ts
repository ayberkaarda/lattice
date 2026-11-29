import { DestroyRef, effect, inject, Injectable, type Provider, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { MapsApi } from '../../../core/http/maps-api';
import { OperationsApi } from '../../../core/http/operations-api';
import { ViewStateApi } from '../../../core/http/view-state-api';
import type {
  CanonicalOperation,
  OperationSubmission,
  OpSubmitMessage,
  UndoRedoRequest,
} from '../../../core/ws/generated/messages';
import {
  type ConnectionState as SocketState,
  MapSocketService,
  type MapSocketStop,
} from '../../../core/ws/map-socket.service';
import type { MapSnapshot } from '../model/map-model';
import { MapStore } from '../store/map.store';
import {
  type ConnectionState,
  MAP_DATA_SOURCE,
  MAP_TRANSPORT,
  type MapDataSource,
  type MapTransport,
  type OperationsPage,
  type OutboundMessage,
  type TransportEvent,
  VIEW_STATE_DATA_SOURCE,
  type ViewStateDataSource,
} from '../store/ports';
import { ViewStateStore } from '../store/view-state.store';

/** Close code reported for a stop that came from a refused ticket rather than a close frame. */
const STOP_CODES: Readonly<Record<MapSocketStop['reason'], number>> = {
  unauthenticated: 4401,
  forbidden: 4403,
  archived: 4410,
};

/** The submission an `op.submit` frame carries (the frame minus its `type`). */
function submissionOf(message: OpSubmitMessage): OperationSubmission {
  return Object.fromEntries(
    Object.entries(message).filter(([key]) => key !== 'type'),
  ) as unknown as OperationSubmission;
}

/**
 * {@link MapTransport} over {@link MapSocketService}. Validated inbound messages are forwarded
 * as they arrive; `hello` marks an opened connection, and every other state change of the
 * socket becomes a `connection` event (a stop carries its close code).
 */
@Injectable()
export class SocketMapTransport implements MapTransport {
  private readonly socket = inject(MapSocketService);
  private readonly listeners = new Set<(event: TransportEvent) => void>();
  private seen: SocketState = 'idle';

  constructor() {
    const subscription = this.socket.messages.subscribe((message) => {
      this.emit(message);
    });
    effect(() => {
      const state = this.socket.state();
      const stop = this.socket.stop();
      untracked(() => {
        this.onState(state, stop);
      });
    });
    inject(DestroyRef).onDestroy(() => {
      subscription.unsubscribe();
      this.listeners.clear();
    });
  }

  connect(mapId: string): void {
    this.socket.connect(mapId);
  }

  disconnect(): void {
    this.socket.disconnect();
  }

  send(message: OutboundMessage): boolean {
    if (message.type === 'presence.update') {
      return this.socket.updatePresence(message.state);
    }
    return this.socket.submit(submissionOf(message)) === 'sent';
  }

  subscribe(listener: (event: TransportEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private onState(state: SocketState, stop: MapSocketStop | null): void {
    if (state === this.seen) {
      return;
    }
    this.seen = state;
    if (state === 'open') {
      return;
    }
    if (state === 'stopped') {
      const code = stop === null ? 1000 : (stop.code ?? STOP_CODES[stop.reason]);
      this.emit({ type: 'connection', state: 'closed', closeCode: code });
      return;
    }
    const mapped: ConnectionState = state;
    this.emit({ type: 'connection', state: mapped });
  }

  private emit(event: TransportEvent): void {
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }
}

/** {@link MapDataSource} over the maps and operations REST clients. */
@Injectable()
export class RestMapDataSource implements MapDataSource {
  private readonly maps = inject(MapsApi);
  private readonly operations = inject(OperationsApi);

  snapshot(mapId: string): Promise<MapSnapshot> {
    return firstValueFrom(this.maps.snapshot(mapId));
  }

  async operationsSince(mapId: string, since: number): Promise<OperationsPage> {
    const page = await firstValueFrom(this.operations.catchUp(mapId, since));
    return { results: page.results, hasMore: page.next !== null };
  }

  /** One page of history newest first, below `before` (rebuilds undo eligibility on load). */
  async operationsBefore(mapId: string, before: number): Promise<OperationsPage> {
    const page = await firstValueFrom(this.operations.history(mapId, before));
    return { results: page.results, hasMore: page.next !== null };
  }

  undo(mapId: string, body: UndoRedoRequest): Promise<CanonicalOperation> {
    return firstValueFrom(this.operations.undo(mapId, body));
  }

  redo(mapId: string, body: UndoRedoRequest): Promise<CanonicalOperation> {
    return firstValueFrom(this.operations.redo(mapId, body));
  }
}

/** {@link ViewStateDataSource} over the view-state REST client. */
@Injectable()
export class RestViewStateDataSource implements ViewStateDataSource {
  private readonly api = inject(ViewStateApi);

  async collapsed(mapId: string): Promise<readonly string[]> {
    return (await firstValueFrom(this.api.get(mapId))).collapsed;
  }

  async setCollapsed(mapId: string, nodeId: string, collapsed: boolean): Promise<void> {
    if (collapsed) {
      await firstValueFrom(this.api.collapse(mapId, nodeId));
    } else {
      await firstValueFrom(this.api.expand(mapId, nodeId));
    }
  }
}

/**
 * Everything one open map needs, scoped to the component that provides it: its own socket
 * (disconnected when the component is destroyed), the port adapters and the two stores.
 */
export function provideMapEditor(): Provider[] {
  return [
    MapSocketService,
    SocketMapTransport,
    { provide: MAP_TRANSPORT, useExisting: SocketMapTransport },
    { provide: MAP_DATA_SOURCE, useClass: RestMapDataSource },
    { provide: VIEW_STATE_DATA_SOURCE, useClass: RestViewStateDataSource },
    ViewStateStore,
    MapStore,
  ];
}
