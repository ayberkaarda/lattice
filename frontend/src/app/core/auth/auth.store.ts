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
import { Subject, firstValueFrom } from 'rxjs';

import { type ApiError, sessionChanged, toApiError } from '../http/api-error';
import type {
  EmailRequest,
  LoginRequest,
  PasswordChangeRequest,
  PasswordResetConfirmRequest,
  RegisterRequest,
  User,
  UserUpdateRequest,
} from '../http/api-schema';
import { AuthApi } from '../http/auth-api';
import { type SessionMessage, SessionSync } from './session-sync';

/**
 * `unknown` before the first restore attempt, `restoring` while the silent refresh runs, then
 * `authenticated` or `anonymous`.
 */
export type AuthStatus = 'unknown' | 'restoring' | 'authenticated' | 'anonymous';

/** Why an authenticated session ended: a local logout, a failed refresh, or another tab. */
export type SessionEndCause = 'logout' | 'expired' | 'remote';

interface AuthState {
  readonly status: AuthStatus;
  readonly user: User | null;
  /** The access token lives only here, in memory; it is never written to any storage. */
  readonly accessToken: string | null;
  readonly accessExpiresAt: string | null;
}

const initialState: AuthState = {
  status: 'unknown',
  user: null,
  accessToken: null,
  accessExpiresAt: null,
};

/**
 * A refresh answered with 401 or 403 means the refresh cookie is gone or unusable; an invalid
 * body means no usable token came back. Either way the session cannot continue.
 */
function isSessionRejected(error: ApiError): boolean {
  return error.status === 401 || error.status === 403 || error.reason === 'UNEXPECTED_RESPONSE';
}

/** Outcome of one turn of the refresh lock. */
interface Rotation {
  /** The token for the waiting callers, or null when there is none. */
  readonly token: string | null;
  /** The hand-over to the other tabs that the lock is held for, if this turn made one. */
  readonly handedOver: Promise<void> | null;
}

/**
 * Session state of the app: the signed-in user and the in-memory access token. The refresh
 * token stays in the HttpOnly cookie; the session is restored on start by a silent refresh.
 */
export const AuthStore = signalStore(
  { providedIn: 'root' },
  withState(initialState),
  withComputed(({ status, user }) => ({
    isAuthenticated: computed(() => status() === 'authenticated'),
    isVerified: computed(() => user()?.is_email_verified === true),
  })),
  withProps(() => {
    const sessionEnded = new Subject<SessionEndCause>();
    return {
      _api: inject(AuthApi),
      _sync: inject(SessionSync),
      _sessionEnded: sessionEnded,
      /** Emits when an authenticated session ends, so the app can leave protected pages. */
      sessionEnded$: sessionEnded.asObservable(),
      _refresh: { inflight: null as Promise<string | null> | null },
      /**
       * Session generation: bumped whenever a session starts or ends (login, logout, expiry,
       * another tab). Work started in one generation never changes the state of another.
       */
      _session: { epoch: 0 },
      _restore: { done: null as Promise<void> | null },
    };
  }),
  withMethods((store) => {
    function setToken(access: string, accessExpiresAt: string): void {
      patchState(store, { accessToken: access, accessExpiresAt });
    }

    function epoch(): number {
      return store._session.epoch;
    }

    function startSession(access: string, accessExpiresAt: string, user: User): void {
      store._session.epoch += 1;
      patchState(store, { status: 'authenticated', user, accessToken: access, accessExpiresAt });
    }

    function endSession(cause: SessionEndCause): void {
      const wasAuthenticated = store.status() === 'authenticated';
      store._session.epoch += 1;
      patchState(store, {
        status: 'anonymous',
        user: null,
        accessToken: null,
        accessExpiresAt: null,
      });
      if (wasAuthenticated) {
        store._sessionEnded.next(cause);
      }
    }

    /**
     * Runs inside the cross-tab lock. Resolves to the token for the callers and the hand-over
     * the lock must stay held for, so callers need not wait for the hand-over itself.
     */
    async function rotate(stale: string | null, startedIn: number): Promise<Rotation> {
      if (epoch() !== startedIn) {
        return { token: null, handedOver: null };
      }
      // The lock can be granted before the previous holder's message arrives; wait for it.
      await store._sync.catchUp();
      if (epoch() !== startedIn) {
        return { token: null, handedOver: null };
      }
      const current = store.accessToken();
      if (current !== null && current !== stale) {
        // Another tab rotated while this one waited for the lock.
        return { token: current, handedOver: null };
      }
      try {
        const token = await firstValueFrom(store._api.refresh());
        if (epoch() !== startedIn) {
          // The session ended or changed while the cookie was rotating; drop the result.
          return { token: null, handedOver: null };
        }
        setToken(token.access, token.access_expires_at);
        const handedOver = store._sync.handOver({
          kind: 'token',
          access: token.access,
          accessExpiresAt: token.access_expires_at,
        });
        return { token: token.access, handedOver };
      } catch (caught: unknown) {
        const error = toApiError(caught);
        if (epoch() !== startedIn) {
          return { token: null, handedOver: null };
        }
        if (!isSessionRejected(error)) {
          throw error;
        }
        endSession('expired');
        return { token: null, handedOver: store._sync.handOver({ kind: 'signed-out' }) };
      }
    }

    /**
     * Gets a fresh access token after `stale` was rejected. Concurrent callers share one
     * refresh, and tabs take turns through the cross-tab lock, so one rotation serves all.
     * Resolves to null (and ends the session) when the server rejects the refresh, and to null
     * without touching anything when `startedIn` is not the current session generation.
     */
    function refreshAccessToken(
      stale: string | null,
      startedIn: number = epoch(),
    ): Promise<string | null> {
      if (startedIn !== epoch()) {
        return Promise.resolve(null);
      }
      if (store._refresh.inflight !== null) {
        return store._refresh.inflight;
      }
      const inflight = new Promise<string | null>((resolve, reject) => {
        store._sync
          .exclusive(async () => {
            const rotation = await rotate(stale, startedIn);
            resolve(rotation.token);
            // Keep the lock until the next holder can see this rotation.
            await rotation.handedOver;
          })
          .catch(reject);
      }).finally(() => {
        store._refresh.inflight = null;
      });
      store._refresh.inflight = inflight;
      return inflight;
    }

    function receive(message: SessionMessage): void {
      switch (message.kind) {
        case 'token':
          if (store.status() === 'authenticated' || store.status() === 'restoring') {
            setToken(message.access, message.accessExpiresAt);
          }
          return;
        case 'signed-in':
          startSession(message.access, message.accessExpiresAt, message.user);
          return;
        case 'signed-out':
          endSession('remote');
          return;
        case 'profile-changed':
          if (store.user()?.id === message.userId) {
            reloadProfile().catch(() => undefined);
          }
          return;
      }
    }

    /** Refetches the signed-in user; resolves to null while signed out. */
    async function reloadProfile(): Promise<User | null> {
      if (store.status() !== 'authenticated') {
        return null;
      }
      const startedIn = epoch();
      const user = await firstValueFrom(store._api.me());
      if (epoch() !== startedIn) {
        throw sessionChanged();
      }
      patchState(store, { user });
      return user;
    }

    function profileChanged(userId: string): void {
      store._sync.publish({ kind: 'profile-changed', userId });
    }

    return {
      _receive: receive,
      refreshAccessToken,
      reloadProfile,

      /** Current session generation; requests compare it to drop results of an ended session. */
      sessionEpoch: epoch,

      /** The refresh in flight, if any; it never rejects. Requests wait for it before sending. */
      pendingRefresh(): Promise<void> | null {
        const inflight = store._refresh.inflight;
        return inflight === null
          ? null
          : inflight.then(
              () => undefined,
              () => undefined,
            );
      },

      /** Restores the session from the refresh cookie once; later calls share the result. */
      restoreSession(): Promise<void> {
        if (store._restore.done !== null) {
          return store._restore.done;
        }
        patchState(store, { status: 'restoring' });
        const startedIn = epoch();
        const done = (async () => {
          try {
            const token = await refreshAccessToken(null, startedIn);
            if (token === null) {
              return;
            }
            const user = await firstValueFrom(store._api.me());
            if (epoch() === startedIn) {
              patchState(store, { status: 'authenticated', user });
            }
          } catch {
            if (epoch() !== startedIn) {
              // Another tab started or ended a session meanwhile; keep that state.
              return;
            }
            // Without a usable session the app starts signed out; the user can sign in again.
            patchState(store, {
              status: 'anonymous',
              user: null,
              accessToken: null,
              accessExpiresAt: null,
            });
          }
        })();
        store._restore.done = done;
        return done;
      },

      /** Resolves once the start-up restore has settled (immediately if it never started). */
      whenRestored(): Promise<void> {
        return store._restore.done ?? Promise.resolve();
      },

      login(credentials: LoginRequest): Promise<User> {
        // Login replaces the refresh cookie, so it takes the cross-tab lock like a refresh and
        // hands the new session over before the next holder can start.
        return store._sync.exclusive(async () => {
          const response = await firstValueFrom(store._api.login(credentials));
          startSession(response.access, response.access_expires_at, response.user);
          await store._sync.handOver({
            kind: 'signed-in',
            access: response.access,
            accessExpiresAt: response.access_expires_at,
            user: response.user,
          });
          return response.user;
        });
      },

      /** Creates an account; the answer is the same whether or not the address exists. */
      async register(body: RegisterRequest): Promise<void> {
        await firstValueFrom(store._api.register(body));
      },

      async verifyEmail(token: string): Promise<User> {
        const startedIn = epoch();
        const verified = await firstValueFrom(store._api.verifyEmail({ token }));
        if (epoch() === startedIn && store.user()?.id === verified.id) {
          patchState(store, { user: verified });
        }
        profileChanged(verified.id);
        return verified;
      },

      async resendVerification(): Promise<void> {
        await firstValueFrom(store._api.resendVerification());
      },

      async requestPasswordReset(body: EmailRequest): Promise<void> {
        await firstValueFrom(store._api.requestPasswordReset(body));
      },

      /** Sets a new password from a reset link; the server ends every session of the account. */
      async confirmPasswordReset(body: PasswordResetConfirmRequest): Promise<void> {
        await firstValueFrom(store._api.confirmPasswordReset(body));
        if (store.status() === 'authenticated') {
          endSession('logout');
          store._sync.publish({ kind: 'signed-out' });
        }
      },

      /** Changes the password; the server replaces the session and this tab adopts the new one. */
      async changePassword(body: PasswordChangeRequest): Promise<void> {
        const startedIn = epoch();
        await store._sync.exclusive(async () => {
          const token = await firstValueFrom(store._api.changePassword(body));
          if (epoch() !== startedIn) {
            throw sessionChanged();
          }
          setToken(token.access, token.access_expires_at);
          await store._sync.handOver({
            kind: 'token',
            access: token.access,
            accessExpiresAt: token.access_expires_at,
          });
        });
      },

      async updateProfile(body: UserUpdateRequest): Promise<User> {
        const startedIn = epoch();
        const user = await firstValueFrom(store._api.updateMe(body));
        if (epoch() !== startedIn) {
          throw sessionChanged();
        }
        patchState(store, { user });
        profileChanged(user.id);
        return user;
      },

      /** Ends the session here and on the server; the local session ends even if the call fails. */
      logout(): Promise<void> {
        return store._sync.exclusive(async () => {
          try {
            await firstValueFrom(store._api.logout());
          } finally {
            endSession('logout');
            await store._sync.handOver({ kind: 'signed-out' });
          }
        });
      },
    };
  }),
  withHooks((store) => {
    let stopListening: (() => void) | null = null;
    return {
      onInit() {
        stopListening = store._sync.subscribe((message) => {
          store._receive(message);
        });
      },
      onDestroy() {
        stopListening?.();
        store._sessionEnded.complete();
      },
    };
  }),
);

export type AuthStore = InstanceType<typeof AuthStore>;
