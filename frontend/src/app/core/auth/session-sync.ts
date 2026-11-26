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

/** The part of the Web Locks API the session needs: one exclusive, named lock. */
export interface SessionLockManager {
  request<T>(name: string, task: () => Promise<T>): Promise<T>;
}

/** The part of `BroadcastChannel` the session needs. */
export interface SessionChannel {
  postMessage(message: SessionMessage): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
  close(): void;
}

export const SESSION_LOCK_NAME = 'lattice-auth-refresh';
export const SESSION_CHANNEL_NAME = 'lattice-auth';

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

/**
 * Coordinates the session between tabs: an exclusive Web Lock serializes refresh-token
 * rotation, and a `BroadcastChannel` hands the result to the other tabs.
 */
@Injectable({ providedIn: 'root' })
export class SessionSync {
  private readonly locks = inject(SESSION_LOCK_MANAGER);
  private readonly channel = inject(SESSION_CHANNEL_FACTORY)();
  private readonly listeners = new Set<(message: SessionMessage) => void>();

  constructor() {
    this.channel?.addEventListener('message', (event) => {
      const message = parseSessionMessage(event.data);
      if (message !== null) {
        for (const listener of this.listeners) {
          listener(message);
        }
      }
    });
    inject(DestroyRef).onDestroy(() => {
      this.listeners.clear();
      this.channel?.close();
    });
  }

  /** Runs `task` while holding the cross-tab refresh lock. */
  exclusive<T>(task: () => Promise<T>): Promise<T> {
    return this.locks === null ? task() : this.locks.request(SESSION_LOCK_NAME, task);
  }

  /** Tells the other tabs about a session change. */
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
}
