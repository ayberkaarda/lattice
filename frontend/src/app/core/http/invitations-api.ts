import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { type Observable, map } from 'rxjs';

import type {
  Invitation,
  InvitationAcceptRequest,
  InvitationCreateRequest,
  InvitationListQuery,
  JsonResponse,
  Workspace,
} from './api-schema';
import { ApiUrl } from './api-url';
import { isInvitation, isInvitationPage, isWorkspace, validated } from './response-guards';
import { type KeysetPager, createKeysetPager } from './keyset';
import { toHttpParams } from './query-params';

export type InvitationPage = JsonResponse<'invitations_list', 200>;

/** Typed calls to the invitation endpoints. */
@Injectable({ providedIn: 'root' })
export class InvitationsApi {
  private readonly http = inject(HttpClient);
  private readonly url = inject(ApiUrl);

  list(slug: string, query: InvitationListQuery = {}): Observable<InvitationPage> {
    return this.http
      .get<unknown>(this.url.to('/workspaces/{slug}/invitations/', { slug }), {
        params: toHttpParams(query),
      })
      .pipe(validated(isInvitationPage, 'invitation list'));
  }

  /** Pending invitations of a workspace, page by page. */
  pager(slug: string, query: Omit<InvitationListQuery, 'cursor'> = {}): KeysetPager<Invitation> {
    return createKeysetPager((cursor) =>
      this.list(slug, cursor === null ? query : { ...query, cursor }),
    );
  }

  /** Invites an address (owners only); the answer is the same whether or not it has an account. */
  create(slug: string, body: InvitationCreateRequest): Observable<Invitation> {
    return this.http
      .post<unknown>(this.url.to('/workspaces/{slug}/invitations/', { slug }), body)
      .pipe(validated(isInvitation, 'invitation'));
  }

  revoke(slug: string, invitationId: string): Observable<void> {
    return this.http
      .delete(
        this.url.to('/workspaces/{slug}/invitations/{invitation_id}/', {
          slug,
          invitation_id: invitationId,
        }),
      )
      .pipe(map(() => undefined));
  }

  /**
   * Accepts an invitation with the token taken from the link's URL fragment and returns the
   * joined workspace.
   */
  accept(body: InvitationAcceptRequest): Observable<Workspace> {
    return this.http
      .post<unknown>(this.url.to('/invitations/accept/'), body)
      .pipe(validated(isWorkspace, 'workspace'));
  }
}
