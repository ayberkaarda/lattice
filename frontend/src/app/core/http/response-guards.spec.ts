import { firstValueFrom, of } from 'rxjs';

import { TEST_USER } from '../testing/auth-fixtures';
import { ApiError } from './api-error';
import {
  isAccessToken,
  isDetail,
  isInvitation,
  isInvitationPage,
  isLoginResponse,
  isMember,
  isMemberPage,
  isUser,
  isWorkspace,
  isWorkspacePage,
  validated,
} from './response-guards';

const workspace = {
  id: 'w-1',
  slug: 'team',
  name: 'Team',
  plan: 'free',
  role: 'owner',
  created_at: '2026-11-01T10:00:00Z',
  created_by: 'u-1',
};
const member = {
  user_id: 'u-2',
  email: 'grace@example.com',
  display_name: 'Grace',
  avatar_url: 'https://cdn.example/grace.png',
  invited_by: null,
  joined_at: '2026-11-02T10:00:00Z',
  role: 'editor',
};
const invitation = {
  id: 'i-1',
  email: 'linus@example.com',
  role: 'viewer',
  invited_by: 'u-1',
  created_at: '2026-11-03T10:00:00Z',
  expires_at: '2026-11-10T10:00:00Z',
};
const token = { access: 'a', access_expires_at: '2026-11-26T12:15:00Z' };

describe('response guards', () => {
  it('accept well-formed payloads', () => {
    expect(isUser(TEST_USER)).toBe(true);
    expect(isUser({ ...TEST_USER, avatar_url: undefined, preferences: undefined })).toBe(true);
    expect(isAccessToken(token)).toBe(true);
    expect(isLoginResponse({ ...token, user: TEST_USER })).toBe(true);
    expect(isDetail({ detail: 'ok' })).toBe(true);
    expect(isWorkspace(workspace)).toBe(true);
    expect(isMember(member)).toBe(true);
    expect(isInvitation(invitation)).toBe(true);
    expect(isWorkspacePage({ next: '/x/?cursor=a', previous: null, results: [workspace] })).toBe(
      true,
    );
    expect(isMemberPage({ next: null, previous: null, results: [member] })).toBe(true);
    expect(isInvitationPage({ next: null, previous: null, results: [] })).toBe(true);
  });

  it.each([
    ['null', null],
    ['an array', [TEST_USER]],
    ['a missing id', { ...TEST_USER, id: undefined }],
    ['a numeric display name', { ...TEST_USER, display_name: 7 }],
    ['a string verification flag', { ...TEST_USER, is_email_verified: 'yes' }],
    ['a javascript avatar', { ...TEST_USER, avatar_url: 'javascript:alert(1)' }],
    ['a relative avatar', { ...TEST_USER, avatar_url: 'not a url' }],
    ['a numeric avatar', { ...TEST_USER, avatar_url: 5 }],
    ['array preferences', { ...TEST_USER, preferences: [] }],
  ])('reject a user with %s', (_label, value) => {
    expect(isUser(value)).toBe(false);
  });

  it('reject other malformed payloads', () => {
    expect(isAccessToken({ access: '', access_expires_at: 'x' })).toBe(false);
    expect(isLoginResponse({ ...token, user: { id: 'u' } })).toBe(false);
    expect(isDetail({})).toBe(false);
    expect(isWorkspace({ ...workspace, role: 'admin' })).toBe(false);
    expect(isWorkspace({ ...workspace, plan: 'gold' })).toBe(false);
    expect(isMember({ ...member, avatar_url: 'http://cdn.example/x.png' })).toBe(false);
    expect(isInvitation({ ...invitation, role: 'owner' })).toBe(false);
    expect(isWorkspacePage({ next: null, previous: null, results: [{ id: 1 }] })).toBe(false);
    expect(isWorkspacePage({ next: 3, previous: null, results: [] })).toBe(false);
    expect(isMemberPage({ next: null, previous: null })).toBe(false);
  });
});

describe('validated', () => {
  it('passes a valid body through', async () => {
    await expect(firstValueFrom(of(token).pipe(validated(isAccessToken, 'token')))).resolves.toBe(
      token,
    );
  });

  it('turns an invalid body into an UNEXPECTED_RESPONSE ApiError', async () => {
    const error: unknown = await firstValueFrom(
      of({ access: 1 }).pipe(validated(isAccessToken, 'access token')),
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ reason: 'UNEXPECTED_RESPONSE', status: 0, retryable: false });
    expect((error as ApiError).detail).toContain('access token');
  });
});
