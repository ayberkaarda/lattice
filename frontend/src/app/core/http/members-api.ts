import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { type Observable, map } from 'rxjs';

import type { JsonResponse, Member, MemberListQuery, MemberRoleRequest } from './api-schema';
import { ApiUrl } from './api-url';
import { isMember, isMemberPage, validated } from './response-guards';
import { type KeysetPager, createKeysetPager } from './keyset';
import { toHttpParams } from './query-params';

export type MemberPage = JsonResponse<'members_list', 200>;

/** Typed calls to `/workspaces/{slug}/members/`. */
@Injectable({ providedIn: 'root' })
export class MembersApi {
  private readonly http = inject(HttpClient);
  private readonly url = inject(ApiUrl);

  list(slug: string, query: MemberListQuery = {}): Observable<MemberPage> {
    return this.http
      .get<unknown>(this.url.to('/workspaces/{slug}/members/', { slug }), {
        params: toHttpParams(query),
      })
      .pipe(validated(isMemberPage, 'member list'));
  }

  /** Members of a workspace, page by page. */
  pager(slug: string, query: Omit<MemberListQuery, 'cursor'> = {}): KeysetPager<Member> {
    return createKeysetPager((cursor) =>
      this.list(slug, cursor === null ? query : { ...query, cursor }),
    );
  }

  /** Changes a member's role (owners only; the last owner cannot be demoted). */
  updateRole(slug: string, userId: string, body: MemberRoleRequest): Observable<Member> {
    return this.http
      .patch<unknown>(
        this.url.to('/workspaces/{slug}/members/{user_id}/', { slug, user_id: userId }),
        body,
      )
      .pipe(validated(isMember, 'member'));
  }

  /** Removes a member, or leaves the workspace when `userId` is the caller. */
  remove(slug: string, userId: string): Observable<void> {
    return this.http
      .delete(this.url.to('/workspaces/{slug}/members/{user_id}/', { slug, user_id: userId }))
      .pipe(map(() => undefined));
  }
}
