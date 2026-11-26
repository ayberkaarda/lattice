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

import { type ApiError, toApiError } from '../../../core/http/api-error';
import type { Invitation, InvitationCreateRequest } from '../../../core/http/api-schema';
import { InvitationsApi } from '../../../core/http/invitations-api';
import { isSuperseded } from '../errors';
import {
  type PageFetch,
  type PagedState,
  createPagedLoader,
  initialPagedState,
} from './paged-list';

export const INVITATION_PAGE_SIZE = 50;

interface InvitationsState extends PagedState<Invitation> {
  readonly slug: string | null;
  readonly sending: boolean;
  readonly revoking: readonly string[];
}

/** Pending invitations of the open workspace: send, list and revoke (owners only). */
export const InvitationsStore = signalStore(
  withState<InvitationsState>({
    ...initialPagedState<Invitation>(),
    slug: null,
    sending: false,
    revoking: [],
  }),
  withComputed(({ cursor, items, status }) => ({
    hasMore: computed(() => cursor() !== null),
    isEmpty: computed(() => status() === 'ready' && items().length === 0),
  })),
  withProps((store) => {
    /** Invitations revoked here (or being revoked); a page read earlier must not bring them back. */
    const gone = new Set<string>();
    return {
      _api: inject(InvitationsApi),
      _gone: gone,
      _pages: createPagedLoader<Invitation>(store, {
        // At most one invitation per address is pending, so the first (newest) entry wins.
        normalize: (items) => {
          const seen = new Set<string>();
          return items.filter((item) => {
            const address = item.email.toLocaleLowerCase();
            const keep = !gone.has(item.id) && !seen.has(address);
            seen.add(address);
            return keep;
          });
        },
      }),
    };
  }),
  withMethods((store) => {
    const fetchPage: PageFetch<Invitation> = (cursor) =>
      store._api.list(store.slug() ?? '', {
        page_size: INVITATION_PAGE_SIZE,
        ...(cursor === null ? {} : { cursor }),
      });

    return {
      load(slug: string): Promise<void> {
        store._gone.clear();
        patchState(store, { slug, revoking: [], sending: false });
        return store._pages.first(fetchPage);
      },

      loadMore(): Promise<void> {
        return store._pages.more(fetchPage);
      },

      /**
       * Sends an invitation for the workspace `slug` and, while the list shows that workspace,
       * puts it at the top. A newer invitation for the same address replaces the open one, so an
       * older entry for that address is dropped; a first page still loading is read again.
       */
      async send(slug: string, body: InvitationCreateRequest): Promise<Invitation | ApiError> {
        const showing = (): boolean => store.slug() === slug;
        if (showing()) {
          patchState(store, { sending: true });
        }
        try {
          const invitation = await firstValueFrom(store._api.create(slug, body));
          if (showing()) {
            const address = invitation.email.toLocaleLowerCase();
            patchState(store, (state) => ({
              items: [
                invitation,
                ...state.items.filter((item) => item.email.toLocaleLowerCase() !== address),
              ],
            }));
            void store._pages.invalidate(fetchPage);
          }
          return invitation;
        } catch (caught: unknown) {
          return toApiError(caught);
        } finally {
          if (showing()) {
            patchState(store, { sending: false });
          }
        }
      },

      /**
       * Revokes an invitation of the workspace `slug`. While the list shows it, the entry
       * leaves at once and comes back at its old place if the server refuses, unless the list
       * was reloaded or a newer invitation for the same address took its place meanwhile.
       * Resolves to the error, or to null on success.
       */
      async revoke(slug: string, invitationId: string): Promise<ApiError | null> {
        const showing = store.slug() === slug;
        const index = showing ? store.items().findIndex((item) => item.id === invitationId) : -1;
        const invitation = store.items()[index];
        if (showing && (invitation === undefined || store.revoking().includes(invitationId))) {
          return null;
        }
        const generation = store._pages.generation();
        if (showing) {
          store._gone.add(invitationId);
          patchState(store, (state) => ({
            revoking: [...state.revoking, invitationId],
            items: state.items.filter((item) => item.id !== invitationId),
          }));
        }
        const current = (): boolean => showing && store.slug() === slug;
        try {
          await firstValueFrom(store._api.revoke(slug, invitationId));
          if (current()) {
            void store._pages.invalidate(fetchPage);
          }
          return null;
        } catch (caught: unknown) {
          const error = toApiError(caught);
          if (current() && isSuperseded(error)) {
            // The account changed meanwhile: the outcome is unknown, so read the list again.
            store._gone.delete(invitationId);
            void store._pages.first(fetchPage);
            return error;
          }
          // NOT_FOUND means the invitation is already gone (accepted, expired or revoked).
          if (current() && invitation !== undefined && error.reason !== 'NOT_FOUND') {
            store._gone.delete(invitationId);
            if (store._pages.generation() !== generation) {
              // The list was replaced while this ran; read it again rather than guess.
              void store._pages.first(fetchPage);
            } else {
              const address = invitation.email.toLocaleLowerCase();
              const replaced = store
                .items()
                .some((item) => item.email.toLocaleLowerCase() === address);
              if (!replaced) {
                patchState(store, (state) => {
                  const items = [...state.items];
                  items.splice(Math.min(index, items.length), 0, invitation);
                  return { items };
                });
              }
            }
          }
          return error;
        } finally {
          if (current()) {
            patchState(store, (state) => ({
              revoking: state.revoking.filter((id) => id !== invitationId),
            }));
          }
        }
      },
    };
  }),
);
export type InvitationsStore = InstanceType<typeof InvitationsStore>;
