import { computed, inject } from '@angular/core';
import {
  patchState,
  signalStore,
  withComputed,
  withMethods,
  withProps,
  withState,
} from '@ngrx/signals';
import { firstValueFrom } from 'rxjs';

import { AuthStore } from '../../../core/auth/auth.store';
import { type ApiError, toApiError } from '../../../core/http/api-error';
import type { Workspace } from '../../../core/http/api-schema';
import { InvitationsApi } from '../../../core/http/invitations-api';
import { InvitationToken } from './invitation-token';

/** Result of the last accept attempt. */
type Outcome = 'none' | 'accepting' | 'accepted' | 'invalid' | 'already-member' | 'failed';

/**
 * What the accept page shows:
 * - `checking` until a session is known (the route is behind the auth guard, so a signed-out
 *   state only shows for the moment before the guard or sign-out moves on),
 * - `missing` when the link carried no token,
 * - `unverified` or `ready` before accepting,
 * - `accepting`, then `accepted`, `invalid` (unknown, expired, used, revoked or addressed to
 *   another account: the server answers all of them the same way), `already-member` or `failed`.
 */
export type AcceptView = 'checking' | 'missing' | 'unverified' | 'ready' | Exclude<Outcome, 'none'>;

interface AcceptState {
  readonly outcome: Outcome;
  readonly workspace: Workspace | null;
  readonly error: ApiError | null;
  /** The server said the email address is not verified, whatever the local session says. */
  readonly unverified: boolean;
}

const initialState: AcceptState = {
  outcome: 'none',
  workspace: null,
  error: null,
  unverified: false,
};

/** Accepting an invitation from its link. */
export const InvitationAcceptStore = signalStore(
  withState(initialState),
  withProps(() => ({
    _api: inject(InvitationsApi),
    _auth: inject(AuthStore),
    _token: inject(InvitationToken),
  })),
  withComputed(({ outcome, unverified, _auth, _token }) => ({
    email: computed(() => _auth.user()?.email ?? null),
    view: computed<AcceptView>(() => {
      const current = outcome();
      if (current !== 'none') {
        return current;
      }
      if (!_auth.isAuthenticated()) {
        return 'checking';
      }
      if (_token.token() === null) {
        return 'missing';
      }
      return unverified() || !_auth.isVerified() ? 'unverified' : 'ready';
    }),
  })),
  withMethods((store) => {
    /** Fetches the profile again; verification may have happened in another tab or device. */
    async function reloadProfile(): Promise<void> {
      try {
        await store._auth.reloadProfile();
      } catch {
        // A failed or superseded reload leaves the known profile; the server still decides.
      }
    }

    async function accept(): Promise<void> {
      const token = store._token.token();
      if (token === null || store.outcome() === 'accepting') {
        return;
      }
      patchState(store, { outcome: 'accepting', error: null });
      try {
        const workspace = await firstValueFrom(store._api.accept({ token }));
        store._token.clear();
        patchState(store, { outcome: 'accepted', workspace, unverified: false });
        if (!store._auth.isVerified()) {
          // The server only accepts verified addresses; let the workspace guard see that.
          await reloadProfile();
        }
      } catch (caught: unknown) {
        const error = toApiError(caught);
        switch (error.reason) {
          case 'INVALID_TOKEN':
            patchState(store, { outcome: 'invalid', error });
            return;
          case 'ALREADY_MEMBER':
            store._token.clear();
            patchState(store, { outcome: 'already-member', error });
            return;
          case 'EMAIL_NOT_VERIFIED':
            patchState(store, { outcome: 'none', error, unverified: true });
            return;
          case 'SESSION_CHANGED':
            // The account changed meanwhile: show the current state, not a stale failure.
            patchState(store, { outcome: 'none', error: null });
            return;
          default:
            patchState(store, { outcome: 'failed', error });
        }
      }
    }

    return {
      /** Remembers the token from the link (if any) and waits for the session restore. */
      async start(token: string | null): Promise<void> {
        if (token !== null) {
          store._token.set(token);
        }
        await store._auth.whenRestored();
      },

      /** Posts the token. Resolves once the outcome is known. */
      accept,

      /**
       * "I have confirmed it": reloads the profile (the address may have been confirmed in
       * another tab), then tries again. The server has the final word on verification.
       */
      async confirmAndRetry(): Promise<void> {
        await reloadProfile();
        patchState(store, { unverified: false });
        await accept();
      },

      /** Goes back to the screen before accepting, for example to try again. */
      reset(): void {
        patchState(store, { outcome: 'none', error: null });
      },

      /** Signs out so the invitee can sign in with the address the invitation was sent to. */
      async switchAccount(): Promise<void> {
        patchState(store, { outcome: 'none', error: null, unverified: false });
        try {
          await store._auth.logout();
        } catch {
          // The local session has ended even when the server call failed.
        }
      },
    };
  }),
);

export type InvitationAcceptStore = InstanceType<typeof InvitationAcceptStore>;
