import { computed, inject } from '@angular/core';
import {
  patchState,
  signalStore,
  withComputed,
  withMethods,
  withProps,
  withState,
} from '@ngrx/signals';
import { firstValueFrom, map } from 'rxjs';

import { AuthStore } from '../../../core/auth/auth.store';
import { type ApiError, toApiError } from '../../../core/http/api-error';
import type { InvitationRole, Member, Role } from '../../../core/http/api-schema';
import { MembersApi } from '../../../core/http/members-api';
import { isSuperseded } from '../errors';
import {
  type PageFetch,
  type PagedState,
  createPagedLoader,
  initialPagedState,
} from './paged-list';

export const MEMBER_PAGE_SIZE = 100;

/** What is running for one member row. */
export type MemberBusy = 'role' | 'remove' | 'transfer';

/**
 * What became of an ownership transfer: `done` with both memberships as the server returned
 * them, `busy` when it was not sent because a change to the caller or the recipient was still
 * running, or `failed` with the server's (or the client's) error.
 */
export type TransferOutcome =
  | { readonly status: 'done'; readonly owner: Member; readonly previousOwner: Member }
  | { readonly status: 'busy' }
  | { readonly status: 'failed'; readonly error: ApiError };

interface MembersState extends PagedState<Member> {
  readonly slug: string | null;
  readonly busy: Readonly<Record<string, MemberBusy>>;
}

/**
 * Memberships the server returned for a transfer, each with the tick of its answer. A page that
 * was requested before that answer arrived may still show the old role; it gets the answer
 * instead. Pages requested later are taken as they are.
 */
interface AnswerLog {
  record(members: readonly Member[]): void;
  /** The tick to pass to `apply` for a page requested now. */
  now(): number;
  /** The member as the page showed it, or a transfer answer that arrived after the request. */
  apply(member: Member, requestedAt: number): Member;
  clear(): void;
}

function createAnswerLog(): AnswerLog {
  const answers = new Map<string, { readonly member: Member; readonly tick: number }>();
  let tick = 0;
  return {
    record(members: readonly Member[]): void {
      tick += 1;
      for (const member of members) {
        answers.set(member.user_id, { member, tick });
      }
    },
    now: () => tick,
    apply(member: Member, requestedAt: number): Member {
      const answer = answers.get(member.user_id);
      return answer !== undefined && answer.tick > requestedAt ? answer.member : member;
    },
    clear(): void {
      answers.clear();
    },
  };
}

function without(
  busy: Readonly<Record<string, MemberBusy>>,
  userId: string,
): Record<string, MemberBusy> {
  return Object.fromEntries(Object.entries(busy).filter(([id]) => id !== userId));
}

/**
 * Members of the open workspace: list, change a role, hand ownership to someone, remove
 * someone, or leave.
 */
export const MembersStore = signalStore(
  withState<MembersState>({ ...initialPagedState<Member>(), slug: null, busy: {} }),
  withProps(() => ({
    _api: inject(MembersApi),
    _auth: inject(AuthStore),
  })),
  withProps((store) => {
    /** Members removed here; a page read before the removal must not bring them back. */
    const removed = new Set<string>();
    return {
      _removed: removed,
      _answers: createAnswerLog(),
      _pages: createPagedLoader<Member>(store, {
        normalize: (items) => {
          const seen = new Set<string>();
          return items.filter((item) => {
            const keep = !removed.has(item.user_id) && !seen.has(item.user_id);
            seen.add(item.user_id);
            return keep;
          });
        },
      }),
    };
  }),
  withComputed(({ items, cursor, _auth }) => {
    const selfId = computed(() => _auth.user()?.id ?? null);
    const self = computed(() => items().find((member) => member.user_id === selfId()) ?? null);
    const ownerCount = computed(() => items().filter((member) => member.role === 'owner').length);
    const complete = computed(() => cursor() === null);
    return {
      selfId,
      self,
      hasMore: computed(() => cursor() !== null),
      ownerCount,
      /**
       * True when the whole list is loaded and the caller is its only owner: they cannot leave
       * or step down until someone else is an owner (the server enforces this too).
       */
      isSoleOwner: computed(() => complete() && self()?.role === 'owner' && ownerCount() === 1),
    };
  }),
  withMethods((store) => {
    const fetchPage: PageFetch<Member> = (cursor) => {
      const requestedAt = store._answers.now();
      return store._api
        .list(store.slug() ?? '', {
          page_size: MEMBER_PAGE_SIZE,
          ...(cursor === null ? {} : { cursor }),
        })
        .pipe(
          map((page) => ({
            ...page,
            results: page.results.map((member) => store._answers.apply(member, requestedAt)),
          })),
        );
    };

    function setBusy(userId: string, kind: MemberBusy | null): void {
      patchState(store, (state) => ({
        busy: kind === null ? without(state.busy, userId) : { ...state.busy, [userId]: kind },
      }));
    }

    function replace(userId: string, update: (member: Member) => Member): void {
      patchState(store, (state) => ({
        items: state.items.map((member) => (member.user_id === userId ? update(member) : member)),
      }));
    }

    /**
     * Removes `userId` from the workspace `slug` (the one the caller confirmed). The list is
     * updated only while it still shows that workspace.
     */
    async function removeMember(slug: string, userId: string): Promise<ApiError | null> {
      const showing = store.slug() === slug;
      if (showing && store.busy()[userId] !== undefined) {
        return null;
      }
      if (showing) {
        setBusy(userId, 'remove');
      }
      try {
        await firstValueFrom(store._api.remove(slug, userId));
        if (store.slug() === slug) {
          store._removed.add(userId);
          patchState(store, (state) => ({
            items: state.items.filter((member) => member.user_id !== userId),
            busy: without(state.busy, userId),
          }));
          void store._pages.invalidate(fetchPage);
        }
        return null;
      } catch (caught: unknown) {
        const error = toApiError(caught);
        if (showing && store.slug() === slug) {
          setBusy(userId, null);
          if (isSuperseded(error)) {
            void store._pages.first(fetchPage);
          }
        }
        return error;
      }
    }

    return {
      load(slug: string): Promise<void> {
        store._removed.clear();
        store._answers.clear();
        patchState(store, { slug, busy: {} });
        return store._pages.first(fetchPage);
      },

      reload(): Promise<void> {
        return store._pages.first(fetchPage);
      },

      loadMore(): Promise<void> {
        return store._pages.more(fetchPage);
      },

      /**
       * Changes a member's role in the workspace `slug`. While the list shows that workspace,
       * the row shows the new role at once and goes back to the old one if the server refuses,
       * unless the list was reloaded meanwhile (then the reloaded role stands). Resolves to the
       * error, or to null on success.
       */
      async changeRole(slug: string, userId: string, role: Role): Promise<ApiError | null> {
        const showing = store.slug() === slug;
        const member = showing ? store.items().find((item) => item.user_id === userId) : undefined;
        if (showing && (member === undefined || member.role === role)) {
          return null;
        }
        if (showing && store.busy()[userId] !== undefined) {
          return null;
        }
        const generation = store._pages.generation();
        const current = (): boolean =>
          showing && store.slug() === slug && store._pages.generation() === generation;
        if (showing) {
          setBusy(userId, 'role');
          replace(userId, (item) => ({ ...item, role }));
        }
        try {
          const updated = await firstValueFrom(store._api.updateRole(slug, userId, { role }));
          if (current()) {
            replace(userId, () => updated);
          }
          if (showing && store.slug() === slug) {
            void store._pages.invalidate(fetchPage);
          }
          return null;
        } catch (caught: unknown) {
          const error = toApiError(caught);
          if (current() && isSuperseded(error)) {
            // The account changed meanwhile: neither keep nor undo the guess, read the list again.
            void store._pages.first(fetchPage);
          } else if (current() && member !== undefined) {
            replace(userId, (item) => (item.role === role ? { ...item, role: member.role } : item));
          }
          return error;
        } finally {
          if (showing && store.slug() === slug) {
            setBusy(userId, null);
          }
        }
      },

      /**
       * Makes `userId` an owner of `slug` and gives the caller `ownRole`, in one request. Unlike
       * a role change nothing is shown before the server agrees: both rows are busy meanwhile,
       * then show the memberships the server returned. While a role change, removal or
       * transfer of either person is running, nothing is sent and the outcome is `busy`.
       */
      async transferOwnership(
        slug: string,
        userId: string,
        ownRole: InvitationRole,
      ): Promise<TransferOutcome> {
        const showing = store.slug() === slug;
        const selfId = store.selfId();
        const rows = selfId === null ? [userId] : [userId, selfId];
        if (showing && rows.some((id) => store.busy()[id] !== undefined)) {
          return { status: 'busy' };
        }
        if (showing) {
          rows.forEach((id) => {
            setBusy(id, 'transfer');
          });
        }
        try {
          const result = await firstValueFrom(
            store._api.transferOwnership(slug, { user_id: userId, own_role: ownRole }),
          );
          if (showing && store.slug() === slug) {
            const updated = [result.owner, result.previous_owner];
            store._answers.record(updated);
            for (const member of updated) {
              replace(member.user_id, () => member);
            }
            void store._pages.invalidate(fetchPage);
          }
          return { status: 'done', owner: result.owner, previousOwner: result.previous_owner };
        } catch (caught: unknown) {
          const error = toApiError(caught);
          if (showing && store.slug() === slug && isSuperseded(error)) {
            void store._pages.first(fetchPage);
          }
          return { status: 'failed', error };
        } finally {
          if (showing && store.slug() === slug) {
            rows.forEach((id) => {
              setBusy(id, null);
            });
          }
        }
      },

      /** Removes another member of `slug`. Resolves to the error, or to null on success. */
      remove(slug: string, userId: string): Promise<ApiError | null> {
        return removeMember(slug, userId);
      },

      /** Leaves the workspace `slug`. Resolves to the error, or to null on success. */
      leave(slug: string): Promise<ApiError | null> {
        const selfId = store.selfId();
        return selfId === null ? Promise.resolve(null) : removeMember(slug, selfId);
      },
    };
  }),
);

export type MembersStore = InstanceType<typeof MembersStore>;
