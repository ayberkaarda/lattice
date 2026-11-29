import { HttpClient } from '@angular/common/http';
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
import { type Observable, Subject, firstValueFrom } from 'rxjs';

import { bearerWithoutRefresh } from '../http/api-context';
import { type ApiError, sessionChanged, toApiError } from '../http/api-error';
import type {
  AccessToken,
  EmailRequest,
  LoginRequest,
  PasswordChangeRequest,
  PasswordResetConfirmRequest,
  RegisterRequest,
  User,
  UserUpdateRequest,
} from '../http/api-schema';
import { ApiUrl } from '../http/api-url';
import { AuthApi } from '../http/auth-api';
import { isUser, validated } from '../http/response-guards';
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

const NO_ROTATION: Rotation = { token: null, handedOver: null };

/** Whether an access token's expiry has passed (an unreadable expiry is left to the server). */
function hasExpired(accessExpiresAt: string): boolean {
  const expiresAt = Date.parse(accessExpiresAt);
  return Number.isFinite(expiresAt) && expiresAt <= Date.now();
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
      _http: inject(HttpClient),
      _url: inject(ApiUrl),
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
      _restore: { done: null as Promise<void> | null, adopted: false },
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
    /**
     * The signed-in user as the server sees the current token. Sent while the refresh lock is
     * held, so it must not wait for (or start) a refresh itself.
     */
    function profileUnderLock(): Observable<User> {
      return store._http
        .get<unknown>(store._url.to('/auth/me/'), { context: bearerWithoutRefresh() })
        .pipe(validated(isUser, 'user'));
    }

    /**
     * Runs inside the cross-tab lock. Resolves to the token for the callers and the hand-over
     * the lock must stay held for, so callers need not wait for the hand-over itself.
     */
    async function rotate(stale: string | null, startedIn: number): Promise<Rotation> {
      if (epoch() !== startedIn) {
        return NO_ROTATION;
      }
      // The lock can be granted before the previous holder's message arrives; wait for it.
      const state = await store._sync.catchUp();
      if (epoch() !== startedIn) {
        return NO_ROTATION;
      }
      const current = store.accessToken();
      if (state === 'current' && current !== null && current !== stale) {
        // Another tab rotated while this one waited for the lock.
        return { token: current, handedOver: null };
      }
      let token: AccessToken;
      try {
        token = await firstValueFrom(store._api.refresh());
      } catch (caught: unknown) {
        const error = toApiError(caught);
        if (epoch() !== startedIn) {
          return NO_ROTATION;
        }
        if (!isSessionRejected(error)) {
          throw error;
        }
        endSession('expired');
        return { token: null, handedOver: store._sync.handOver({ kind: 'signed-out' }) };
      }
      if (epoch() !== startedIn) {
        // The session ended or changed while the cookie was rotating; drop the result.
        return NO_ROTATION;
      }
      const known = store.status() === 'authenticated' ? store.user() : null;
      let user: User;
      if (state === 'current' && known !== null) {
        user = known;
      } else {
        // Which account the cookie belongs to is not known here (start-up, or a hand-over that
        // never arrived): ask the server before the token serves any request of this tab.
        // Other requests wait for this refresh, so only this call carries the new token.
        setToken(token.access, token.access_expires_at);
        try {
          user = await firstValueFrom(profileUnderLock());
        } catch (caught: unknown) {
          if (epoch() === startedIn) {
            endSession('expired');
          }
          throw toApiError(caught);
        }
        if (epoch() !== startedIn) {
          return NO_ROTATION;
        }
      }
      const sameSession = known?.id === user.id;
      if (sameSession) {
        patchState(store, {
          user,
          accessToken: token.access,
          accessExpiresAt: token.access_expires_at,
        });
      } else {
        // A different account (or none before): requests of the old session are not replayed.
        startSession(token.access, token.access_expires_at, user);
      }
      const handedOver = store._sync.handOver({
        kind: 'token',
        access: token.access,
        accessExpiresAt: token.access_expires_at,
        user,
      });
      return { token: sameSession ? token.access : null, handedOver };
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

    /**
     * Takes over a session another tab handed over while this one is still restoring. An
     * expired token is not taken over: the restore then refreshes on its own.
     */
    function adopt(access: string, accessExpiresAt: string, user: User): void {
      if (hasExpired(accessExpiresAt)) {
        return;
      }
      store._restore.adopted = true;
      startSession(access, accessExpiresAt, user);
    }

    function receive(message: SessionMessage): void {
      switch (message.kind) {
        case 'token':
          // A token is only ever installed with the account it belongs to.
          if (store.status() === 'authenticated' && store.user()?.id === message.user.id) {
            setToken(message.access, message.accessExpiresAt);
          } else if (store.status() === 'authenticated') {
            startSession(message.access, message.accessExpiresAt, message.user);
          } else if (store.status() === 'restoring') {
            adopt(message.access, message.accessExpiresAt, message.user);
          }
          return;
        case 'signed-in':
          if (store.status() === 'restoring') {
            adopt(message.access, message.accessExpiresAt, message.user);
          } else {
            startSession(message.access, message.accessExpiresAt, message.user);
          }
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
        const signedOut = (): void => {
          // Without a usable session the app starts signed out; the user can sign in again.
          patchState(store, {
            status: 'anonymous',
            user: null,
            accessToken: null,
            accessExpiresAt: null,
          });
        };
        const done = (async () => {
          try {
            // The rotation also loads the profile and starts the session (or adopts the one
            // another tab handed over meanwhile).
            await refreshAccessToken(null, startedIn);
          } catch {
            if (epoch() === startedIn) {
              signedOut();
              return;
            }
            // Otherwise another tab started or ended a session meanwhile; keep that state.
          }
          if (store.status() === 'restoring') {
            signedOut();
          } else if (store._restore.adopted && store.status() === 'authenticated') {
            // A session taken over from another tab is confirmed with the server before the
            // start-up ends (and guards decide): a rejected token refreshes, a dead cookie
            // signs every tab out. A transient failure keeps the session.
            await reloadProfile().catch(() => undefined);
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
          // Numbered like every other end of session, so no tab repeats the ended one later.
          await store._sync.exclusive(() => store._sync.handOver({ kind: 'signed-out' }));
        }
      },

      /** Changes the password; the server replaces the session and this tab adopts the new one. */
      async changePassword(body: PasswordChangeRequest): Promise<void> {
        const startedIn = epoch();
        await store._sync.exclusive(async () => {
          // Another tab may have switched or ended the session before this turn; never send
          // the password change of one account while the cookie belongs to another.
          const state = await store._sync.catchUp();
          const user = store.user();
          if (state === 'unknown' || epoch() !== startedIn || user === null) {
            // Without the newest session state the cookie may belong to another account.
            throw sessionChanged();
          }
          const token = await firstValueFrom(store._api.changePassword(body));
          if (epoch() !== startedIn) {
            throw sessionChanged();
          }
          setToken(token.access, token.access_expires_at);
          await store._sync.handOver({
            kind: 'token',
            access: token.access,
            accessExpiresAt: token.access_expires_at,
            user,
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
