import { DestroyRef, Injectable, InjectionToken, inject } from '@angular/core';

import type { User } from '../http/api-schema';
import { isUser } from '../http/response-guards';

/**
 * Messages tabs of the same origin exchange about the session. They travel in memory over
 * `BroadcastChannel`; nothing is written to storage. A token always travels with the account
 * it belongs to, so a receiver never pairs it with another account's profile.
 */
export type SessionMessage =
  | {
      readonly kind: 'token';
      readonly access: string;
      readonly accessExpiresAt: string;
      readonly user: User;
    }
  | {
      readonly kind: 'signed-in';
      readonly access: string;
      readonly accessExpiresAt: string;
      readonly user: User;
    }
  | { readonly kind: 'signed-out' }
  /** The profile of `userId` changed (e.g. email verified); tabs of that account refetch it. */
  | { readonly kind: 'profile-changed'; readonly userId: string };

/** Asks the other tabs to repeat the newest session state they know, from `generation` on. */
export interface SessionStateRequest {
  readonly kind: 'state-request';
  readonly generation: number;
}

/**
 * A message as it travels between tabs. Changes of the refresh cookie carry the generation the
 * sending tab handed over, so receivers can order them and drop superseded ones.
 */
export type SessionEnvelope =
  (SessionMessage & { readonly generation?: number }) | SessionStateRequest;

/** How a lock is taken: `exclusive` (the default) or `shared` with other shared holders. */
export interface SessionLockOptions {
  readonly mode?: 'exclusive' | 'shared';
}

/** The part of the Web Locks API the session needs: named locks and their holders. */
export interface SessionLockManager {
  request<T>(name: string, task: () => Promise<T>, options?: SessionLockOptions): Promise<T>;
  /** Names of the locks currently held by any tab of this origin. */
  held(): Promise<readonly string[]>;
}

/** The part of `BroadcastChannel` the session needs. */
export interface SessionChannel {
  postMessage(message: SessionEnvelope): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
  close(): void;
}

/**
 * Whether a lock holder knows the newest session state: `current` when it has received every
 * hand-over, `unknown` when one exists that it could not receive (lost message, no channel).
 */
export type CatchUpResult = 'current' | 'unknown';

export const SESSION_LOCK_NAME = 'lattice-auth-refresh';
export const SESSION_CHANNEL_NAME = 'lattice-auth';
/**
 * Prefix of the generation locks. Every tab that knows generation `n` (the one that made it
 * and those that received it) holds `<prefix><n>` in shared mode until a newer generation
 * reaches it or the tab closes.
 */
export const SESSION_GENERATION_LOCK_PREFIX = 'lattice-auth-generation:';

/**
 * How long a lock holder waits for a hand-over it knows was made before it treats the session
 * state as unknown. Messages arrive within milliseconds; this only bounds a lost one.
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
    request: async <T>(
      name: string,
      task: () => Promise<T>,
      options?: SessionLockOptions,
    ): Promise<T> => {
      let result: T | undefined;
      const callback = async (): Promise<void> => {
        result = await task();
      };
      await (options?.mode === undefined
        ? locks.request(name, callback)
        : locks.request(name, { mode: options.mode }, callback));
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
  const user = data['user'];
  if (
    typeof access !== 'string' ||
    access === '' ||
    typeof accessExpiresAt !== 'string' ||
    !isUser(user)
  ) {
    return null;
  }
  if (kind === 'token' || kind === 'signed-in') {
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
  readonly done: (result: CatchUpResult) => void;
}

/**
 * Coordinates the session between tabs: an exclusive Web Lock serializes every change of the
 * refresh cookie, and a `BroadcastChannel` hands the result to the other tabs.
 *
 * The lock can be granted to the next tab before the previous holder's message reaches it, so
 * the message alone cannot tell the next holder that the cookie already changed. Every change
 * is therefore numbered (its generation): before the holder releases the session lock it takes
 * the generation lock of the new number, and every tab that receives it takes the same lock in
 * shared mode. The next holder reads the held lock names (ordered after the release by the lock
 * manager itself); when a generation it has not received exists, it asks the other tabs to
 * repeat their newest state and waits for it before it decides anything. Older generations
 * that arrive late are dropped before they reach any listener.
 */
@Injectable({ providedIn: 'root' })
export class SessionSync {
  private readonly locks = inject(SESSION_LOCK_MANAGER);
  private readonly channel = inject(SESSION_CHANNEL_FACTORY)();
  private readonly timeoutMs = inject(SESSION_HANDOVER_TIMEOUT_MS);
  private readonly listeners = new Set<(message: SessionMessage) => void>();
  private readonly waiters = new Set<HandoverWaiter>();
  /** Highest generation this tab has applied or handed over. */
  private received = 0;
  /** The hand-over of generation `received`, repeated to tabs that ask for it. */
  private latest: (SessionMessage & { readonly generation: number }) | null = null;
  private holding: { readonly generation: number; readonly release: () => void } | null = null;
  private destroyed = false;

  constructor() {
    this.channel?.addEventListener('message', (event) => {
      this.dispatch(event.data);
    });
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      this.listeners.clear();
      this.holding?.release();
      this.holding = null;
      for (const waiter of [...this.waiters]) {
        waiter.done('unknown');
      }
      this.channel?.close();
    });
  }

  /** Runs `task` while holding the cross-tab refresh lock. */
  exclusive<T>(task: () => Promise<T>): Promise<T> {
    return this.locks === null ? task() : this.locks.request(SESSION_LOCK_NAME, task);
  }

  /**
   * Call while holding the lock, before reading the session state: resolves to `current` once
   * this tab has received every change of the refresh cookie that earlier holders handed over,
   * or to `unknown` when such a change exists but did not reach this tab in time.
   */
  catchUp(): Promise<CatchUpResult> {
    return this.withLatest((latest): CatchUpResult | Promise<CatchUpResult> => {
      if (latest <= this.received || this.destroyed) {
        return 'current';
      }
      const channel = this.channel;
      if (channel === null) {
        return 'unknown';
      }
      return new Promise<CatchUpResult>((resolve) => {
        const waiter: HandoverWaiter = {
          generation: latest,
          done: (result) => {
            clearTimeout(timer);
            this.waiters.delete(waiter);
            resolve(result);
          },
        };
        const timer = setTimeout(() => {
          waiter.done('unknown');
        }, this.timeoutMs);
        this.waiters.add(waiter);
        // The message may predate this tab's channel; any tab that knows it repeats it.
        channel.postMessage({ kind: 'state-request', generation: latest });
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
      const generation = Math.max(latest, this.received) + 1;
      const envelope = { ...message, generation };
      this.received = generation;
      this.latest = envelope;
      this.channel?.postMessage(envelope);
      return this.hold(generation);
    });
  }

  /** Tells the other tabs about a session change that does not touch the refresh cookie. */
  publish(message: SessionMessage): void {
    if (message.kind === 'signed-out') {
      this.forget();
    }
    this.channel?.postMessage(message);
  }

  /** Listens to messages from other tabs; returns the function that stops listening. */
  subscribe(listener: (message: SessionMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private dispatch(data: unknown): void {
    const generation = parseGeneration(data);
    if (isRecord(data) && data['kind'] === 'state-request') {
      if (generation !== null && this.latest !== null && this.received >= generation) {
        this.channel?.postMessage(this.latest);
      }
      return;
    }
    const message = parseSessionMessage(data);
    if (message === null) {
      return;
    }
    if (generation === null && message.kind === 'signed-out') {
      this.forget();
    }
    if (generation !== null) {
      if (generation <= this.received) {
        // Superseded by a change this tab already applied or made.
        return;
      }
      this.received = generation;
      this.latest = { ...message, generation };
    }
    for (const listener of this.listeners) {
      listener(message);
    }
    if (generation !== null) {
      void this.hold(generation);
      for (const waiter of [...this.waiters]) {
        if (waiter.generation <= generation) {
          waiter.done('current');
        }
      }
    }
  }

  /** An unnumbered end of session makes the remembered hand-over obsolete: never repeat it. */
  private forget(): void {
    this.latest = null;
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

  /**
   * Takes the shared generation lock and keeps it until a newer generation is known or the tab
   * ends; the lock of the previous generation is released once the new one is held.
   */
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
          { mode: 'shared' },
        )
        .catch(() => {
          granted();
        });
    });
  }
}
