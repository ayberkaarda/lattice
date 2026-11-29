import { DOCUMENT, DestroyRef, Injectable, type Signal, inject, signal } from '@angular/core';
import { type Observable, Subject, firstValueFrom } from 'rxjs';

import { APP_CONFIG } from '../config/app-config';
import { type ApiError, toApiError } from '../http/api-error';
import type { Role } from '../http/api-schema';
import { RealtimeApi } from '../http/realtime-api';
import { backoffDelay, retryDelayFromDetail } from './backoff';
import type { OperationSubmission, PresenceState } from './generated/messages';
import { validateOpSubmitMessage, validatePresenceUpdateMessage } from './generated/validators';
import { type MapSocketMessage, parseInbound } from './inbound';
import {
  MAP_SOCKET_AUTH,
  MAP_SOCKET_LOGGER,
  MAP_SOCKET_OPTIONS,
  SOCKET_CLOCK,
  WEB_SOCKET_FACTORY,
  type WebSocketLike,
} from './map-socket-env';
import { mapSocketUrl } from './ws-url';

/**
 * - `idle`: no map selected.
 * - `connecting`: first ticket fetch and handshake for the selected map.
 * - `open`: `hello` received; messages flow and sends are accepted.
 * - `reconnecting`: the connection dropped (or never came up) and a retry is scheduled or
 *   running; catch up after the next `hello`.
 * - `stopped`: the server refused the map for good; see {@link MapSocketService.stop}.
 */
export type ConnectionState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'stopped';

/** Why the socket stopped reconnecting. */
export interface MapSocketStop {
  /**
   * `unauthenticated`: the session ended (4401 twice, or a failed refresh); sign in again.
   * `forbidden`: no access to the map (4403, or 403/404 for the ticket); remove its content.
   * `archived`: the map is archived (4410, or 409 for the ticket); stop mutations.
   */
  readonly reason: 'unauthenticated' | 'forbidden' | 'archived';
  /** Close code, or null when the ticket request was refused. */
  readonly code: number | null;
}

/** Outcome of a send: `not-open` before `hello` or while reconnecting, `invalid` for a body the contract rejects. */
export type SendResult = 'sent' | 'not-open' | 'invalid';

/** Client-side close code for a connection that went silent (4000–4999 are application codes). */
const SILENT_CLOSE = 4000;

/**
 * The realtime connection of one map (`ws-protocol.md`, WebSocket connection lifecycle).
 *
 * `connect(mapId)` fetches a fresh ticket before every attempt, opens the socket and keeps it
 * alive: `ping` every 25 s, `auth.renew` with a fresh ticket well inside 15 minutes, and
 * reconnects with exponential backoff (0.5 s to 30 s, jittered). Close 4401 refreshes the
 * access token and retries once; 4403 and 4410 stop and surface {@link stop}; 4429 backs off.
 *
 * Inbound frames are validated with the generated contract validators; invalid frames are
 * logged and dropped. Valid ones are emitted on {@link messages}. The service holds no map
 * state: the consumer catches up after each `hello` (its `version` is the watermark) and owns
 * the pending submissions, which it resends after reconnecting.
 *
 * Provide it in the editor's component providers so it is disconnected on destroy.
 */
@Injectable({ providedIn: 'root' })
export class MapSocketService {
  private readonly tickets = inject(RealtimeApi);
  private readonly config = inject(APP_CONFIG);
  private readonly documentBase = inject(DOCUMENT).baseURI;
  private readonly createSocket = inject(WEB_SOCKET_FACTORY);
  private readonly clock = inject(SOCKET_CLOCK);
  private readonly options = inject(MAP_SOCKET_OPTIONS);
  private readonly auth = inject(MAP_SOCKET_AUTH);
  private readonly log = inject(MAP_SOCKET_LOGGER);

  private readonly stateSignal = signal<ConnectionState>('idle');
  private readonly stopSignal = signal<MapSocketStop | null>(null);
  private readonly watermarkSignal = signal<number | null>(null);
  private readonly roleSignal = signal<Role | null>(null);
  private readonly mapIdSignal = signal<string | null>(null);
  private readonly inbound = new Subject<MapSocketMessage>();

  /** Connection state of the selected map. */
  readonly state: Signal<ConnectionState> = this.stateSignal.asReadonly();
  /** Set when the socket stopped for good; cleared by the next `connect`. */
  readonly stop: Signal<MapSocketStop | null> = this.stopSignal.asReadonly();
  /** Latest committed map version from `hello` or `pong`; never a reason to advance a cursor. */
  readonly watermark: Signal<number | null> = this.watermarkSignal.asReadonly();
  /** The caller's role from the latest `hello` (re-sent on a role change). */
  readonly role: Signal<Role | null> = this.roleSignal.asReadonly();
  /** The selected map, or null while idle. */
  readonly mapId: Signal<string | null> = this.mapIdSignal.asReadonly();
  /** Every valid inbound message, in arrival order. */
  readonly messages: Observable<MapSocketMessage> = this.inbound.asObservable();

  /** Bumped on connect/disconnect; async work of an older generation is discarded. */
  private generation = 0;
  private socket: WebSocketLike | null = null;
  private ready = false;
  private everReady = false;
  private failures = 0;
  private authRetried = false;
  private lastInbound = 0;
  private reconnectTimer: unknown = null;
  private heartbeatTimer: unknown = null;
  private renewTimer: unknown = null;
  private presenceTimer: unknown = null;
  private handshakeTimer: unknown = null;
  private presence: PresenceState | null = null;
  private presenceDirty = false;
  private nextPresenceAt = 0;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.disconnect();
      this.inbound.complete();
    });
  }

  /** Connects to `mapId`, leaving any other map first. Connecting to the current map again does nothing. */
  connect(mapId: string): void {
    if (this.mapIdSignal() === mapId && this.stateSignal() !== 'stopped') {
      return;
    }
    this.reset();
    this.mapIdSignal.set(mapId);
    this.stateSignal.set('connecting');
    void this.open(this.generation, mapId);
  }

  /** Closes the socket and forgets the map; nothing reconnects afterwards. */
  disconnect(): void {
    this.reset();
    this.stateSignal.set('idle');
  }

  /** Sends one `op.submit`; it is answered by `op.ack` or `op.reject` on {@link messages}. */
  submit(submission: OperationSubmission): SendResult {
    const message = { type: 'op.submit', ...submission };
    if (!validateOpSubmitMessage(message)) {
      this.log(`refused an invalid op.submit (${submission.kind})`);
      return 'invalid';
    }
    return this.send(message) ? 'sent' : 'not-open';
  }

  /**
   * Replaces this connection's presence state. Updates are coalesced to the latest state and
   * spaced by the presence interval; the latest state is sent again after every reconnect.
   * Returns false for a state the contract rejects.
   */
  updatePresence(state: PresenceState): boolean {
    if (!validatePresenceUpdateMessage({ type: 'presence.update', state })) {
      this.log('refused an invalid presence.update');
      return false;
    }
    this.presence = state;
    this.presenceDirty = true;
    this.schedulePresence();
    return true;
  }

  private reset(): void {
    this.generation += 1;
    this.clearTimers();
    this.clearTimer('reconnect');
    this.dropSocket(1000);
    this.everReady = false;
    this.failures = 0;
    this.authRetried = false;
    this.presence = null;
    this.presenceDirty = false;
    this.nextPresenceAt = 0;
    this.mapIdSignal.set(null);
    this.stopSignal.set(null);
    this.watermarkSignal.set(null);
    this.roleSignal.set(null);
  }

  private async open(generation: number, mapId: string): Promise<void> {
    this.reconnectTimer = null;
    let ticket: string;
    try {
      ticket = (await firstValueFrom(this.tickets.ticket(mapId))).ticket;
    } catch (caught: unknown) {
      if (generation === this.generation) {
        this.ticketFailed(generation, mapId, toApiError(caught));
      }
      return;
    }
    if (generation !== this.generation) {
      return;
    }
    let socket: WebSocketLike;
    try {
      socket = this.createSocket(mapSocketUrl(this.config.wsUrl, this.documentBase, mapId, ticket));
    } catch {
      this.log('could not open the socket');
      this.scheduleReconnect(generation, mapId);
      return;
    }
    this.socket = socket;
    this.lastInbound = this.clock.now();
    socket.onmessage = (event) => {
      if (this.socket === socket) {
        this.lastInbound = this.clock.now();
        this.receive(event.data);
      }
    };
    socket.onclose = (event) => {
      if (this.socket === socket) {
        this.closed(generation, mapId, event.code);
      }
    };
    socket.onerror = () => undefined;
    // Without a validated hello in time, the attempt is treated as failed.
    this.handshakeTimer = this.clock.setTimeout(() => {
      this.handshakeTimer = null;
      if (this.socket === socket && !this.ready) {
        this.log('no hello from the server; reconnecting');
        this.dropSocket(SILENT_CLOSE);
        this.clearTimers();
        this.scheduleReconnect(generation, mapId);
      }
    }, this.options.silenceMs);
  }

  private ticketFailed(generation: number, mapId: string, error: ApiError): void {
    switch (error.reason) {
      case 'MAP_ARCHIVED':
        this.halt('archived', null);
        return;
      case 'NOT_FOUND':
      case 'FORBIDDEN':
        this.halt('forbidden', null);
        return;
      case 'NOT_AUTHENTICATED':
      case 'AUTHENTICATION_FAILED':
      case 'SESSION_CHANGED':
        this.halt('unauthenticated', null);
        return;
      default:
        this.scheduleReconnect(generation, mapId, (error.retryAfterSeconds ?? 0) * 1000);
    }
  }

  private receive(data: unknown): void {
    const parsed = parseInbound(data);
    if (!parsed.ok) {
      this.log(`dropped a frame: ${parsed.problem}`);
      return;
    }
    const message = parsed.message;
    switch (message.type) {
      case 'hello':
        this.hello(message.version, message.role);
        break;
      case 'pong':
        this.watermarkSignal.set(message.version);
        break;
      case 'error':
        this.serverError(message.reason, message.detail);
        break;
      default:
        break;
    }
    this.inbound.next(message);
  }

  private hello(version: number, role: Role): void {
    this.watermarkSignal.set(version);
    this.roleSignal.set(role);
    if (this.ready) {
      // A role change re-sends hello on the same connection; the timers keep running.
      return;
    }
    this.clearTimer('handshake');
    this.ready = true;
    this.everReady = true;
    this.failures = 0;
    this.authRetried = false;
    this.stateSignal.set('open');
    this.scheduleHeartbeat();
    this.scheduleRenew(this.options.renewMs);
    this.presenceDirty = this.presence !== null;
    this.schedulePresence();
  }

  private serverError(reason: string, detail: string): void {
    if (reason === 'SERVICE_UNAVAILABLE' && detail.includes('auth.renew')) {
      this.scheduleRenew(this.options.renewRetryMs);
      return;
    }
    if (reason === 'RATE_LIMITED' && detail.includes('presence')) {
      const delay = retryDelayFromDetail(detail) ?? this.options.presenceIntervalMs;
      this.nextPresenceAt = this.clock.now() + delay;
      this.presenceDirty = this.presence !== null;
      this.clearTimer('presence');
      this.schedulePresence();
    }
  }

  private closed(generation: number, mapId: string, code: number): void {
    this.socket = null;
    this.ready = false;
    this.clearTimers();
    switch (code) {
      case 4401:
        void this.reauthenticate(generation, mapId);
        return;
      case 4403:
        this.halt('forbidden', code);
        return;
      case 4410:
        this.halt('archived', code);
        return;
      case 4429:
        this.scheduleReconnect(generation, mapId, this.options.rateLimitedMinMs);
        return;
      default:
        this.scheduleReconnect(generation, mapId);
    }
  }

  private async reauthenticate(generation: number, mapId: string): Promise<void> {
    if (this.authRetried) {
      this.halt('unauthenticated', 4401);
      return;
    }
    this.authRetried = true;
    this.stateSignal.set('reconnecting');
    let refreshed: boolean;
    try {
      refreshed = await this.auth.refresh();
    } catch {
      refreshed = false;
    }
    if (generation !== this.generation) {
      return;
    }
    if (refreshed) {
      void this.open(generation, mapId);
    } else {
      this.halt('unauthenticated', 4401);
    }
  }

  private halt(reason: MapSocketStop['reason'], code: number | null): void {
    this.generation += 1;
    this.clearTimers();
    this.clearTimer('reconnect');
    this.dropSocket(1000);
    this.stopSignal.set({ reason, code });
    this.stateSignal.set('stopped');
  }

  private scheduleReconnect(generation: number, mapId: string, minimumMs = 0): void {
    this.stateSignal.set(this.everReady ? 'reconnecting' : 'connecting');
    const delay = Math.max(
      minimumMs,
      backoffDelay(
        this.failures,
        this.clock.random(),
        this.options.backoffBaseMs,
        this.options.backoffMaxMs,
      ),
    );
    this.failures += 1;
    this.clearTimer('reconnect');
    this.reconnectTimer = this.clock.setTimeout(() => {
      if (generation === this.generation) {
        void this.open(generation, mapId);
      }
    }, delay);
  }

  private scheduleHeartbeat(): void {
    this.heartbeatTimer = this.clock.setTimeout(() => {
      this.heartbeatTimer = null;
      this.heartbeat();
    }, this.options.heartbeatMs);
  }

  private heartbeat(): void {
    const socket = this.socket;
    const mapId = this.mapIdSignal();
    if (socket === null || mapId === null) {
      return;
    }
    if (this.clock.now() - this.lastInbound >= this.options.silenceMs) {
      this.log('no traffic from the server; reconnecting');
      this.dropSocket(SILENT_CLOSE);
      this.ready = false;
      this.clearTimers();
      this.scheduleReconnect(this.generation, mapId);
      return;
    }
    this.send({ type: 'ping' });
    this.scheduleHeartbeat();
  }

  private scheduleRenew(delayMs: number): void {
    this.clearTimer('renew');
    this.renewTimer = this.clock.setTimeout(() => {
      this.renewTimer = null;
      void this.renew();
    }, delayMs);
  }

  private async renew(): Promise<void> {
    const socket = this.socket;
    const mapId = this.mapIdSignal();
    if (socket === null || mapId === null) {
      return;
    }
    let ticket: string;
    try {
      ticket = (await firstValueFrom(this.tickets.ticket(mapId))).ticket;
    } catch {
      if (this.socket === socket) {
        this.log('could not fetch a renewal ticket; retrying');
        this.scheduleRenew(this.options.renewRetryMs);
      }
      return;
    }
    if (this.socket !== socket || !this.ready) {
      return;
    }
    this.send({ type: 'auth.renew', ticket });
    this.scheduleRenew(this.options.renewMs);
  }

  private schedulePresence(): void {
    if (!this.ready || !this.presenceDirty || this.presenceTimer !== null) {
      return;
    }
    const wait = this.nextPresenceAt - this.clock.now();
    if (wait <= 0) {
      this.flushPresence();
      return;
    }
    this.presenceTimer = this.clock.setTimeout(() => {
      this.presenceTimer = null;
      this.flushPresence();
    }, wait);
  }

  private flushPresence(): void {
    if (!this.ready || !this.presenceDirty || this.presence === null) {
      return;
    }
    this.send({ type: 'presence.update', state: this.presence });
    this.presenceDirty = false;
    this.nextPresenceAt = this.clock.now() + this.options.presenceIntervalMs;
  }

  private send(message: object): boolean {
    const socket = this.socket;
    if (socket === null || !this.ready) {
      return false;
    }
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      this.log('send failed');
      return false;
    }
  }

  private dropSocket(code: number): void {
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    if (socket === null) {
      return;
    }
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close(code);
    } catch {
      // Already closing; nothing else to release.
    }
  }

  /** Clears the timers bound to one socket (handshake, heartbeat, renewal, presence). */
  private clearTimers(): void {
    this.clearTimer('handshake');
    this.clearTimer('heartbeat');
    this.clearTimer('renew');
    this.clearTimer('presence');
  }

  private clearTimer(name: 'reconnect' | 'handshake' | 'heartbeat' | 'renew' | 'presence'): void {
    const key = `${name}Timer` as const;
    const handle = this[key];
    if (handle !== null) {
      this.clock.clearTimeout(handle);
      this[key] = null;
    }
  }
}
