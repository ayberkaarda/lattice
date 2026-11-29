import { InjectionToken, inject } from '@angular/core';

import { AuthStore } from '../auth/auth.store';

/**
 * The part of the browser `WebSocket` the map socket uses. The browser sets `Origin` itself;
 * the server checks it against its allowlist before anything else.
 */
export interface WebSocketLike {
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

/** Opens sockets; replaced by a fake in tests. */
export const WEB_SOCKET_FACTORY = new InjectionToken<WebSocketFactory>('WEB_SOCKET_FACTORY', {
  providedIn: 'root',
  factory: () => (url) => new WebSocket(url),
});

/** Timers, clock and randomness of the map socket; replaced by a manual clock in tests. */
export interface SocketClock {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** Milliseconds, monotonic enough to measure silence. */
  now(): number;
  /** A number in `[0, 1)` for backoff jitter. */
  random(): number;
}

export const SOCKET_CLOCK = new InjectionToken<SocketClock>('SOCKET_CLOCK', {
  providedIn: 'root',
  factory: () => ({
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: (handle) => {
      globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
    },
    now: () => Date.now(),
    random: () => Math.random(),
  }),
});

/** Timing of the map socket, in milliseconds. */
export interface MapSocketOptions {
  /** Application `ping` cadence (the server closes after 60 s of silence). */
  readonly heartbeatMs: number;
  /** Without any inbound frame (or without hello after opening) for this long the connection is treated as dead. */
  readonly silenceMs: number;
  /** `auth.renew` cadence; the server requires one at least every 15 minutes. */
  readonly renewMs: number;
  /** Delay before trying a failed renewal again. */
  readonly renewRetryMs: number;
  /** Reconnect backoff, doubling from base to max with jitter. */
  readonly backoffBaseMs: number;
  readonly backoffMaxMs: number;
  /** Minimum reconnect delay after close 4429 (socket cap or abuse). */
  readonly rateLimitedMinMs: number;
  /** Minimum spacing of presence updates (the server allows 10 per second). */
  readonly presenceIntervalMs: number;
}

export const DEFAULT_MAP_SOCKET_OPTIONS: MapSocketOptions = {
  heartbeatMs: 25_000,
  silenceMs: 60_000,
  renewMs: 12 * 60_000,
  renewRetryMs: 15_000,
  backoffBaseMs: 500,
  backoffMaxMs: 30_000,
  rateLimitedMinMs: 5_000,
  presenceIntervalMs: 100,
};

export const MAP_SOCKET_OPTIONS = new InjectionToken<MapSocketOptions>('MAP_SOCKET_OPTIONS', {
  providedIn: 'root',
  factory: () => DEFAULT_MAP_SOCKET_OPTIONS,
});

/** How the socket refreshes authentication after close 4401. */
export interface MapSocketAuth {
  /** Resolves to true when a fresh access token is available, false when the session is over. */
  refresh(): Promise<boolean>;
}

export const MAP_SOCKET_AUTH = new InjectionToken<MapSocketAuth>('MAP_SOCKET_AUTH', {
  providedIn: 'root',
  factory: () => {
    const auth = inject(AuthStore);
    return {
      refresh: async () =>
        (await auth.refreshAccessToken(auth.accessToken(), auth.sessionEpoch())) !== null,
    };
  },
});

/** Reports dropped frames and socket problems. Messages never contain frame content or tickets. */
export type MapSocketLogger = (message: string) => void;

export const MAP_SOCKET_LOGGER = new InjectionToken<MapSocketLogger>('MAP_SOCKET_LOGGER', {
  providedIn: 'root',
  factory: () => (message) => {
    console.warn(`[map socket] ${message}`);
  },
});
