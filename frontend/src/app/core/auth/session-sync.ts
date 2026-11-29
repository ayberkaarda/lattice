import { DestroyRef, Injectable, InjectionToken, inject } from '@angular/core';

import type { User } from '../http/api-schema';
import { isUser } from '../http/response-guards';

/**
 * Messages tabs of the same origin exchange about the session. They travel in memory over
 * `BroadcastChannel`; nothing is written to storage.
 */
export type SessionMessage =
  | { readonly kind: 'token'; readonly access: string; readonly accessExpiresAt: string }
  | {
      readonly kind: 'signed-in';
      readonly access: string;
      readonly accessExpiresAt: string;
      readonly user: User;
    }
  | { readonly kind: 'signed-out' }
  /** The profile of `userId` changed (e.g. email verified); tabs of that account refetch it. */
  | { readonly kind: 'profile-changed'; readonly userId: string };

/**
 * A message as it travels between tabs. Changes of the refresh cookie carry the generation the
 * sending tab handed over, so the next lock holder can tell whether it has received them.
 */
export type SessionEnvelope = SessionMessage & { readonly generation?: number };

/** The part of the Web Locks API the session needs: exclusive named locks and their holders. */
export interface SessionLockManager {
  request<T>(name: string, task: () => Promise<T>): Promise<T>;
  /** Names of the locks currently held by any tab of this origin. */
  held(): Promise<readonly string[]>;
}

/** The part of `BroadcastChannel` the session needs. */
export interface SessionChannel {
  postMessage(message: SessionEnvelope): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
  close(): void;
}

export const SESSION_LOCK_NAME = 'lattice-auth-refresh';
export const SESSION_CHANNEL_NAME = 'lattice-auth';
/**
 * Prefix of the generation locks. The tab that last changed the refresh cookie holds
 * `<prefix><generation>` until a newer generation reaches it or the tab closes.
 */
export const SESSION_GENERATION_LOCK_PREFIX = 'lattice-auth-generation:';

/**
 * How long a lock holder waits for a hand-over it knows was sent before it gives up and works
 * from its own state. Messages arrive within milliseconds; this only bounds a lost one.
 */
export const SESSION_HANDOVER_TIMEOUT_MS = new InjectionToken<number>(
  'SESSION_HANDOVER_TIMEOUT_MS',
  { providedIn: 'root', factory: () => 2000 },
);

/** Web Locks of this browser, or null where the API is missing (the server lock still holds). */
export function browserLockManager(nav: Navigator | undefined): SessionLockManager | null {
  const locks = nav?.locks;
  if (locks === undefined) {
    return null;
  }
  return {
    request: async <T>(name: string, task: () => Promise<T>): Promise<T> => {
      let result: T | undefined;
      await locks.request(name, async () => {
        result = await task();
      });
      return result as T;
    },
    held: async (): Promise<readonly string[]> => {
      if (typeof locks.query !== 'function') {
        return [];
      }
      const snapshot = await locks.query();
      return (snapshot.held ?? []).flatMap((lock) => (lock.name === undefined ? [] : [lock.name]));
    },
  };
}

export const SESSION_LOCK_MANAGER = new InjectionToken<SessionLockManager | null>(
  'SESSION_LOCK_MANAGER',
  {
    providedIn: 'root',
    factory: () => browserLockManager(globalThis.navigator),
  },
);

/** Opens the session channel, or returns null where `BroadcastChannel` is missing. */
export type SessionChannelFactory = () => SessionChannel | null;

export const SESSION_CHANNEL_FACTORY = new InjectionToken<SessionChannelFactory>(
  'SESSION_CHANNEL_FACTORY',
  {
    providedIn: 'root',
    factory: () => () =>
      typeof BroadcastChannel === 'function' ? new BroadcastChannel(SESSION_CHANNEL_NAME) : null,
  },
);

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validates a message received from another tab; anything malformed is dropped. */
export function parseSessionMessage(data: unknown): SessionMessage | null {
  if (!isRecord(data)) {
    return null;
  }
  const kind = data['kind'];
  if (kind === 'signed-out') {
    return { kind };
  }
  if (kind === 'profile-changed') {
    const userId = data['userId'];
    return typeof userId === 'string' && userId !== '' ? { kind, userId } : null;
  }
  const access = data['access'];
  const accessExpiresAt = data['accessExpiresAt'];
  if (typeof access !== 'string' || access === '' || typeof accessExpiresAt !== 'string') {
    return null;
  }
  if (kind === 'token') {
    return { kind, access, accessExpiresAt };
  }
  const user = data['user'];
  if (kind === 'signed-in' && isUser(user)) {
    return { kind, access, accessExpiresAt, user };
  }
  return null;
}

/** The hand-over generation a message carries, or null when it has none or a malformed one. */
export function parseGeneration(data: unknown): number | null {
  if (!isRecord(data)) {
    return null;
  }
  const generation = data['generation'];
  return typeof generation === 'number' && Number.isSafeInteger(generation) && generation > 0
    ? generation
    : null;
}

/** The highest generation among the held generation locks, or 0 when none is held. */
function latestGeneration(names: readonly string[]): number {
  let latest = 0;
  for (const name of names) {
    if (name.startsWith(SESSION_GENERATION_LOCK_PREFIX)) {
      const generation = Number(name.slice(SESSION_GENERATION_LOCK_PREFIX.length));
      if (Number.isSafeInteger(generation) && generation > latest) {
        latest = generation;
      }
    }
  }
  return latest;
}

interface HandoverWaiter {
  readonly generation: number;
  readonly done: () => void;
}

/**
 * Coordinates the session between tabs: an exclusive Web Lock serializes refresh-token
 * rotation, and a `BroadcastChannel` hands the result to the other tabs.
 *
 * The lock can be granted to the next tab before the previous holder's message reaches it, so
 * the message alone cannot tell the next holder that the cookie already rotated. Every change
 * of the refresh cookie is therefore numbered: before it releases the session lock, the holder
 * takes a generation lock named after the new number. The next holder reads the held lock names
 * (ordered after the release by the lock manager itself) and, when a generation it has not
 * received yet exists, waits for that message before it decides anything.
 */
@Injectable({ providedIn: 'root' })
export class SessionSync {
  private readonly locks = inject(SESSION_LOCK_MANAGER);
  private readonly channel = inject(SESSION_CHANNEL_FACTORY)();
  private readonly timeoutMs = inject(SESSION_HANDOVER_TIMEOUT_MS);
  private readonly listeners = new Set<(message: SessionMessage) => void>();
  private readonly waiters = new Set<HandoverWaiter>();
  /** Highest generation this tab has received or handed over. */
  private received = 0;
  /**
   * Highest generation that existed when this tab opened its channel (null until known). Their
   * messages were sent before this tab could listen, so it never waits for them.
   */
  private baseline: number | null = null;
  private readonly baselineKnown: Promise<void>;
  private holding: { readonly generation: number; readonly release: () => void } | null = null;
  private destroyed = false;

  constructor() {
    this.channel?.addEventListener('message', (event) => {
      const message = parseSessionMessage(event.data);
      if (message === null) {
        return;
      }
      for (const listener of this.listeners) {
        listener(message);
      }
      const generation = parseGeneration(event.data);
      if (generation !== null) {
        this.receive(generation);
      }
    });
    this.baselineKnown = this.withLatest((latest) => {
      this.baseline = latest;
    });
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      this.listeners.clear();
      this.holding?.release();
      this.holding = null;
      for (const waiter of [...this.waiters]) {
        waiter.done();
      }
      this.channel?.close();
    });
  }

  /** Runs `task` while holding the cross-tab refresh lock. */
  exclusive<T>(task: () => Promise<T>): Promise<T> {
    return this.locks === null ? task() : this.locks.request(SESSION_LOCK_NAME, task);
  }

  /**
   * Call while holding the lock, before reading the session state: resolves once this tab has
   * received every change of the refresh cookie that earlier lock holders handed over (or after
   * the hand-over timeout, should a message never arrive).
   */
  catchUp(): Promise<void> {
    if (this.locks === null) {
      return Promise.resolve();
    }
    const baseline = this.baseline;
    if (baseline === null) {
      return this.baselineKnown.then(() => this.catchUp());
    }
    return this.withLatest((latest) => {
      if (latest <= Math.max(this.received, baseline) || this.destroyed) {
        return undefined;
      }
      return new Promise<void>((resolve) => {
        const waiter: HandoverWaiter = {
          generation: latest,
          done: () => {
            clearTimeout(timer);
            this.waiters.delete(waiter);
            resolve();
          },
        };
        const timer = setTimeout(waiter.done, this.timeoutMs);
        this.waiters.add(waiter);
      });
    });
  }

  /**
   * Call while holding the lock, after changing the refresh cookie: numbers the change, tells
   * the other tabs and marks it as the latest generation. Resolves once the generation lock is
   * held, so releasing the session lock afterwards cannot overtake it.
   */
  handOver(message: SessionMessage): Promise<void> {
    return this.withLatest((latest) => {
      const generation = Math.max(latest, this.baseline ?? 0, this.received) + 1;
      this.received = generation;
      this.channel?.postMessage({ ...message, generation });
      return this.hold(generation);
    });
  }

  /** Tells the other tabs about a session change that does not touch the refresh cookie. */
  publish(message: SessionMessage): void {
    this.channel?.postMessage(message);
  }

  /** Listens to messages from other tabs; returns the function that stops listening. */
  subscribe(listener: (message: SessionMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private receive(generation: number): void {
    if (generation <= this.received) {
      return;
    }
    this.received = generation;
    if (this.holding !== null && this.holding.generation < generation) {
      // A newer generation exists; the next lock holder looks for that one.
      this.holding.release();
      this.holding = null;
    }
    for (const waiter of [...this.waiters]) {
      if (waiter.generation <= generation) {
        waiter.done();
      }
    }
  }

  /**
   * Runs `next` with the highest held generation. Without a lock snapshot nothing is known to be
   * in flight, so it then works from this tab's own state.
   */
  private withLatest<T>(next: (latest: number) => T | PromiseLike<T>): Promise<T> {
    const locks = this.locks;
    if (locks === null) {
      return Promise.resolve(next(0));
    }
    let snapshot: Promise<readonly string[]>;
    try {
      snapshot = locks.held();
    } catch {
      return Promise.resolve(next(0));
    }
    return snapshot.then(
      (names) => next(latestGeneration(names)),
      () => next(0),
    );
  }

  /** Takes the generation lock and keeps it until a newer generation arrives or the tab ends. */
  private hold(generation: number): Promise<void> {
    const locks = this.locks;
    if (locks === null || this.destroyed) {
      return Promise.resolve();
    }
    return new Promise<void>((granted) => {
      locks
        .request(
          `${SESSION_GENERATION_LOCK_PREFIX}${String(generation)}`,
          () =>
            new Promise<void>((release) => {
              if (this.destroyed || this.received > generation) {
                release();
              } else {
                this.holding?.release();
                this.holding = { generation, release };
              }
              granted();
            }),
        )
        .catch(() => {
          granted();
        });
    });
  }
}
