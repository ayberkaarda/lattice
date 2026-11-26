import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';

import { AuthStore } from '../../../core/auth/auth.store';
import { TEST_USER, signIn } from '../../../core/testing/auth-fixtures';
import { provideApiTesting, settle } from '../../../core/testing/http-testing';
import { expectCall, fail, workspace, superseded } from '../testing/workspace-testing';
import { InvitationsApi } from '../../../core/http/invitations-api';
import { throwError } from 'rxjs';
import { InvitationAcceptStore } from './invitation-accept.store';
import { InvitationToken, tokenFromFragment } from './invitation-token';

const ACCEPT = '/invitations/accept/';

function setup() {
  TestBed.configureTestingModule({ providers: [...provideApiTesting(), InvitationAcceptStore] });
  return {
    store: TestBed.inject(InvitationAcceptStore),
    auth: TestBed.inject(AuthStore),
    token: TestBed.inject(InvitationToken),
    backend: TestBed.inject(HttpTestingController),
  };
}

async function signedIn(verified = true) {
  const context = setup();
  await signIn(context.auth, context.backend, 'token-1', {
    ...TEST_USER,
    is_email_verified: verified,
  });
  await context.store.start('secret-token');
  return context;
}

describe('tokenFromFragment', () => {
  it.each([
    ['token=abc', 'abc'],
    ['#token=abc&x=1', 'abc'],
    ['token=%20abc%20', 'abc'],
    ['', null],
    [null, null],
    ['token=', null],
    ['other=1', null],
    [`token=${'a'.repeat(513)}`, null],
  ])('reads %s', (fragment, expected) => {
    expect(tokenFromFragment(fragment)).toBe(expected);
  });
});

describe('InvitationAcceptStore', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('shows nothing to act on until there is a session', async () => {
    const { store, auth, backend } = setup();
    expect(store.view()).toBe('checking');
    const restore = auth.restoreSession();
    expect(store.view()).toBe('checking');
    await settle();
    fail(expectCall(backend, 'POST', '/auth/refresh/'), 'AUTHENTICATION_FAILED', 401);
    await restore;
    await store.start('secret-token');
    expect(store.view()).toBe('checking');
  });

  it('says the link is incomplete without a token', async () => {
    const { store, auth, backend } = setup();
    await signIn(auth, backend);
    await store.start(null);
    expect(store.view()).toBe('missing');
    await store.accept();
    backend.expectNone(() => true);
  });

  it('asks an unverified user to confirm the address first', async () => {
    const { store } = await signedIn(false);
    expect(store.view()).toBe('unverified');
    expect(store.email()).toBe(TEST_USER.email);
  });

  it('accepts with the token in the body and forgets the token', async () => {
    const { store, token, backend } = await signedIn();
    expect(store.view()).toBe('ready');
    const accepted = store.accept();
    expect(store.view()).toBe('accepting');
    // A second click while accepting is ignored.
    await store.accept();
    const request = expectCall(backend, 'POST', ACCEPT);
    expect(request.request.body).toEqual({ token: 'secret-token' });
    expect(request.request.urlWithParams).not.toContain('secret-token');
    request.flush(workspace({ role: 'editor' }), { status: 201, statusText: 'Created' });
    await accepted;
    expect(store.view()).toBe('accepted');
    expect(store.workspace()?.role).toBe('editor');
    expect(token.token()).toBeNull();
  });

  it('shows an unusable token as invalid and keeps it for another account', async () => {
    const { store, token, backend } = await signedIn();
    const accepted = store.accept();
    fail(expectCall(backend, 'POST', ACCEPT), 'INVALID_TOKEN', 400);
    await accepted;
    expect(store.view()).toBe('invalid');
    expect(token.token()).toBe('secret-token');

    const switched = store.switchAccount();
    expectCall(backend, 'POST', '/auth/logout/').flush(null, { status: 204, statusText: '' });
    await switched;
    expect(store.view()).toBe('checking');
  });

  it('signs out locally even when the logout call fails', async () => {
    const { store, backend } = await signedIn();
    const switched = store.switchAccount();
    fail(expectCall(backend, 'POST', '/auth/logout/'), 'SERVICE_UNAVAILABLE', 503);
    await switched;
    expect(store.view()).toBe('checking');
  });

  it('tells an existing member that nothing changed', async () => {
    const { store, token, backend } = await signedIn();
    const accepted = store.accept();
    fail(expectCall(backend, 'POST', ACCEPT), 'ALREADY_MEMBER', 409);
    await accepted;
    expect(store.view()).toBe('already-member');
    expect(token.token()).toBeNull();
  });

  it('trusts the server when it says the address is not verified', async () => {
    const { store, backend } = await signedIn();
    const accepted = store.accept();
    fail(expectCall(backend, 'POST', ACCEPT), 'EMAIL_NOT_VERIFIED', 403);
    await accepted;
    expect(store.view()).toBe('unverified');

    const retried = store.accept();
    expectCall(backend, 'POST', ACCEPT).flush(workspace(), { status: 200, statusText: 'OK' });
    await retried;
    expect(store.view()).toBe('accepted');
  });

  it('offers a retry after other failures', async () => {
    const { store, backend } = await signedIn();
    const accepted = store.accept();
    fail(expectCall(backend, 'POST', ACCEPT), 'RATE_LIMITED', 429);
    await accepted;
    expect(store.view()).toBe('failed');
    expect(store.error()?.reason).toBe('RATE_LIMITED');
    store.reset();
    expect(store.view()).toBe('ready');
  });

  it('drops a result that arrived for another session', async () => {
    const { store } = await signedIn();
    vi.spyOn(TestBed.inject(InvitationsApi), 'accept').mockReturnValueOnce(throwError(superseded));
    await store.accept();
    expect(store.view()).toBe('ready');
    expect(store.error()).toBeNull();
  });

  it('reads the profile again when the server accepted an address this tab thought unverified', async () => {
    const { store, auth, backend } = await signedIn(false);
    const retried = store.confirmAndRetry();
    await settle();
    // Another tab confirmed the address, but reading the profile fails here for now.
    fail(expectCall(backend, 'GET', '/auth/me/'), 'INTERNAL_ERROR', 500);
    await settle();
    expectCall(backend, 'POST', ACCEPT).flush(workspace(), { status: 201, statusText: 'Created' });
    await settle();
    expectCall(backend, 'GET', '/auth/me/').flush(TEST_USER);
    await retried;
    expect(store.view()).toBe('accepted');
    expect(auth.isVerified()).toBe(true);
  });
});
