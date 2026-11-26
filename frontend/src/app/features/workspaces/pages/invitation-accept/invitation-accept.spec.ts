import { HttpTestingController } from '@angular/common/http/testing';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { fireEvent, screen } from '@testing-library/angular';

import { AuthStore } from '../../../../core/auth/auth.store';
import { TEST_USER, signIn } from '../../../../core/testing/auth-fixtures';
import { provideApiTesting, settle } from '../../../../core/testing/http-testing';
import { PendingFragment } from '../../../../core/auth/pending-fragment';
import { InvitationToken } from '../../data/invitation-token';
import { INVITATION_ROUTES } from '../../invitation.routes';
import { expectCall, fail, workspace } from '../../testing/workspace-testing';

@Component({ template: '' })
class Blank {}

const ACCEPT = '/invitations/accept/';

type Session = 'verified' | 'unverified';

async function start(
  session: Session,
  url = '/invitations/accept#token=secret-token',
  before: () => void = () => undefined,
) {
  TestBed.configureTestingModule({
    providers: [
      ...provideApiTesting(),
      provideRouter(
        [
          { path: 'invitations/accept', children: INVITATION_ROUTES },
          { path: 'login', component: Blank },
          { path: 'workspaces/:slug', component: Blank },
          { path: 'workspaces', component: Blank },
        ],
        withComponentInputBinding(),
      ),
    ],
  });
  const backend = TestBed.inject(HttpTestingController);
  const auth = TestBed.inject(AuthStore);
  await signIn(auth, backend, 'token-1', {
    ...TEST_USER,
    is_email_verified: session === 'verified',
  });
  before();
  const harness = await RouterTestingHarness.create(url);
  await flush(harness);
  return { harness, backend, router: TestBed.inject(Router) };
}

async function flush(harness: RouterTestingHarness): Promise<void> {
  await settle();
  await harness.fixture.whenStable();
  await settle();
  await harness.fixture.whenStable();
}

function heading(): HTMLElement {
  return screen.getByRole('heading', { level: 1 });
}

describe('InvitationAccept', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('takes the token out of the address bar and keeps it in memory only', async () => {
    const { router } = await start('verified');
    expect(router.url).toBe('/invitations/accept');
    expect(TestBed.inject(InvitationToken).token()).toBe('secret-token');
    expect(heading().textContent).toContain('Join the workspace');
    expect(document.activeElement).toBe(heading());
  });

  it('accepts on request and opens the joined workspace', async () => {
    const { harness, backend } = await start('verified');
    expect(screen.getByText(TEST_USER.email)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Accept invitation' }));
    await flush(harness);
    const request = expectCall(backend, 'POST', ACCEPT);
    expect(request.request.body).toEqual({ token: 'secret-token' });
    request.flush(workspace({ name: 'Atlas', slug: 'atlas', role: 'viewer' }), {
      status: 201,
      statusText: 'Created',
    });
    await flush(harness);
    expect(heading().textContent).toContain('You joined Atlas');
    expect(screen.getByText(/Your role is Viewer/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open workspace' }).getAttribute('href')).toBe(
      '/workspaces/atlas',
    );
    expect(document.activeElement).toBe(heading());
  });

  it('asks an unverified user to confirm the address and lets them retry', async () => {
    const { harness, backend } = await start('unverified');
    expect(heading().textContent).toContain('Confirm your email address first');
    expect(screen.getByRole('link', { name: 'Email confirmation' }).getAttribute('href')).toBe(
      '/verify-email',
    );
    fireEvent.click(screen.getByRole('button', { name: 'I have confirmed it' }));
    await flush(harness);
    // The profile is read again first; here it is still unverified, and so is the server.
    expectCall(backend, 'GET', '/auth/me/').flush({ ...TEST_USER, is_email_verified: false });
    await flush(harness);
    fail(expectCall(backend, 'POST', ACCEPT), 'EMAIL_NOT_VERIFIED', 403);
    await flush(harness);
    expect(heading().textContent).toContain('Confirm your email address first');
  });

  it('accepts once the address was confirmed in another tab, without a reload', async () => {
    const { harness, backend } = await start('unverified');
    fireEvent.click(screen.getByRole('button', { name: 'I have confirmed it' }));
    await flush(harness);
    expectCall(backend, 'GET', '/auth/me/').flush(TEST_USER);
    await flush(harness);
    expect(TestBed.inject(AuthStore).isVerified()).toBe(true);
    expectCall(backend, 'POST', ACCEPT).flush(workspace(), { status: 201, statusText: 'Created' });
    await flush(harness);
    expect(heading().textContent).toContain('You joined Research Lab');
  });

  it('claims the token the sign-in guard kept for this page', async () => {
    const { harness, backend, router } = await start('verified', '/invitations/accept', () => {
      TestBed.inject(PendingFragment).stash('/invitations/accept', 'token=kept-token');
    });
    const pending = TestBed.inject(PendingFragment);
    expect(router.url).toBe('/invitations/accept');
    expect(heading().textContent).toContain('Join the workspace');
    fireEvent.click(screen.getByRole('button', { name: 'Accept invitation' }));
    await flush(harness);
    const request = expectCall(backend, 'POST', ACCEPT);
    expect(request.request.body).toEqual({ token: 'kept-token' });
    request.flush(workspace(), { status: 201, statusText: 'Created' });
    await flush(harness);
    expect(pending.claim('/invitations/accept')).toBeNull();
  });

  it('explains an unusable link, including a different account, and switches accounts', async () => {
    const { harness, backend, router } = await start('verified');
    fireEvent.click(screen.getByRole('button', { name: 'Accept invitation' }));
    await flush(harness);
    fail(expectCall(backend, 'POST', ACCEPT), 'INVALID_TOKEN', 400);
    await flush(harness);
    expect(heading().textContent).toContain('This invitation cannot be used');
    expect(screen.getByText(/works only for the address it was sent to/)).toBeTruthy();
    expect(screen.getByText(TEST_USER.email)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Use a different account' }));
    await flush(harness);
    expectCall(backend, 'POST', '/auth/logout/').flush(null, { status: 204, statusText: '' });
    await flush(harness);
    expect(router.url).toBe('/login?returnUrl=%2Finvitations%2Faccept');
  });

  it('tells an existing member that nothing changed', async () => {
    const { harness, backend } = await start('verified');
    fireEvent.click(screen.getByRole('button', { name: 'Accept invitation' }));
    await flush(harness);
    fail(expectCall(backend, 'POST', ACCEPT), 'ALREADY_MEMBER', 409);
    await flush(harness);
    expect(heading().textContent).toContain('You are already a member');
    expect(screen.getByRole('link', { name: 'Go to your workspaces' }).getAttribute('href')).toBe(
      '/workspaces',
    );
  });

  it('shows other failures with a retry', async () => {
    const { harness, backend } = await start('verified');
    fireEvent.click(screen.getByRole('button', { name: 'Accept invitation' }));
    await flush(harness);
    fail(expectCall(backend, 'POST', ACCEPT), 'RATE_LIMITED', 429, {}, { 'Retry-After': '60' });
    await flush(harness);
    expect(heading().textContent).toContain('The invitation could not be accepted');
    expect(screen.getByRole('alert').textContent).toContain('Try again in 60 seconds.');

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await flush(harness);
    expectCall(backend, 'POST', ACCEPT).flush(workspace(), { status: 200, statusText: 'OK' });
    await flush(harness);
    expect(heading().textContent).toContain('You joined Research Lab');
  });

  it('says the link is incomplete when it carries no token', async () => {
    await start('verified', '/invitations/accept');
    expect(heading().textContent).toContain('This invitation link is incomplete');
  });

  it('works with the keyboard alone', async () => {
    const { harness, backend } = await start('verified');
    const accept = screen.getByRole('button', { name: 'Accept invitation' });
    accept.focus();
    // Native buttons turn Enter into a click; jsdom needs the click dispatched for it.
    fireEvent.keyDown(accept, { key: 'Enter' });
    fireEvent.click(accept);
    await flush(harness);
    expectCall(backend, 'POST', ACCEPT).flush(workspace(), { status: 201, statusText: 'Created' });
    await flush(harness);
    expect(document.activeElement).toBe(heading());
  });
});
