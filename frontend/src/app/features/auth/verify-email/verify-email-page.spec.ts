import { Location } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { screen } from '@testing-library/angular';

import { TEST_USER } from '../../../core/testing/auth-fixtures';
import { failWith, type PageOptions, setupPage } from '../testing/auth-testing';
import { VerifyEmailPage } from './verify-email-page';

const VERIFY = '/api/v1/auth/verify-email/';
const RESEND = '/api/v1/auth/verify-email/resend/';
const UNVERIFIED = { ...TEST_USER, is_email_verified: false };

async function openVerify(url: string, options: PageOptions = {}) {
  const page = await setupPage(
    [{ path: 'auth/verify-email', component: VerifyEmailPage }],
    options,
  );
  await page.open(url);
  return page;
}

function heading(): string {
  return screen.getByRole('heading', { level: 1 }).textContent.trim();
}

describe('VerifyEmailPage with a link token', () => {
  it('confirms the address, removes the token from the URL and offers sign-in', async () => {
    const { backend, stable } = await openVerify('/auth/verify-email#token=abc_123-XYZ');
    expect(TestBed.inject(Location).path(true)).toBe('/auth/verify-email');

    expect(heading()).toBe('Confirming your email address');
    const request = backend.expectOne(VERIFY);
    expect(request.request.body).toEqual({ token: 'abc_123-XYZ' });
    expect(request.request.headers.has('Authorization')).toBe(false);
    request.flush({ ...UNVERIFIED, is_email_verified: true });
    await stable();

    expect(heading()).toBe('Email address confirmed');
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/auth/login');
  });

  it('updates the signed-in user and continues to the workspaces', async () => {
    const { backend, store, stable } = await openVerify('/auth/verify-email#token=abc', {
      user: UNVERIFIED,
    });

    backend.expectOne(VERIFY).flush(TEST_USER);
    await stable();

    expect(store.isVerified()).toBe(true);
    expect(
      screen.getByRole('link', { name: 'Continue to your workspaces' }).getAttribute('href'),
    ).toBe('/workspaces');
  });

  it('explains an invalid link to a signed-out visitor and offers to sign in', async () => {
    const { backend, stable } = await openVerify('/auth/verify-email#token=abc');

    failWith(backend, VERIFY, 'INVALID_TOKEN', 400);
    await stable();

    expect(heading()).toBe('We could not confirm your email address');
    expect(screen.getByRole('alert').textContent).toContain(
      'This confirmation link is invalid, has expired or was already used.',
    );
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe(
      '/auth/login?returnUrl=%2Fauth%2Fverify-email',
    );
  });

  it('lets a signed-in, unconfirmed user ask for a new link after an invalid one', async () => {
    const { backend, stable } = await openVerify('/auth/verify-email#token=abc', {
      user: UNVERIFIED,
    });

    failWith(backend, VERIFY, 'INVALID_TOKEN', 400);
    await stable();
    screen.getByRole('button', { name: 'Send a new link' }).click();
    await stable();
    backend.expectOne(RESEND).flush({ detail: 'sent' });
    await stable();

    expect(screen.getByText(/We sent a new link to ada@example.com/u)).toBeTruthy();
  });

  it('sends an already confirmed user on when the link was used before', async () => {
    const { backend, stable } = await openVerify('/auth/verify-email#token=abc', {
      user: TEST_USER,
    });

    failWith(backend, VERIFY, 'INVALID_TOKEN', 400);
    await stable();

    expect(screen.getByRole('link', { name: 'Continue to your workspaces' })).toBeTruthy();
  });

  it('offers a retry when the service is unavailable, then succeeds', async () => {
    const { backend, stable } = await openVerify('/auth/verify-email#token=abc');

    failWith(backend, VERIFY, 'SERVICE_UNAVAILABLE', 503);
    await stable();
    expect(screen.getByRole('alert').textContent).toContain('temporarily unavailable');

    screen.getByRole('button', { name: 'Try again' }).click();
    await stable();
    expect(heading()).toBe('Confirming your email address');
    backend.expectOne(VERIFY).flush(TEST_USER);
    await stable();

    expect(heading()).toBe('Email address confirmed');
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
  });

  it('gives a retry hint when confirmations are throttled', async () => {
    const { backend, stable } = await openVerify('/auth/verify-email#token=abc');

    failWith(backend, VERIFY, 'RATE_LIMITED', 429, {}, { 'Retry-After': '7200' });
    await stable();

    expect(screen.getByRole('alert').textContent).toContain('Try again in 2 hours.');
  });

  it('treats a malformed token like a visit without a link', async () => {
    const { backend } = await openVerify('/auth/verify-email#token=%3Cscript%3E');

    backend.expectNone(VERIFY);
    expect(heading()).toBe('Confirm your email address');
  });
});

describe('VerifyEmailPage without a token', () => {
  it('asks an unconfirmed user to confirm and sends a new link', async () => {
    const { backend, stable } = await openVerify('/auth/verify-email', { user: UNVERIFIED });

    expect(heading()).toBe('Confirm your email address');
    expect(screen.getByText('ada@example.com')).toBeTruthy();
    const button = screen.getByRole('button', { name: 'Send a new link' });
    button.click();
    await stable();
    expect(button.getAttribute('aria-busy')).toBe('true');
    button.click();
    backend.expectOne(RESEND).flush({ detail: 'sent' });
    await stable();

    const sent = screen.getByText(/We sent a new link/u);
    expect(sent.closest('[aria-live="polite"]')).not.toBeNull();
  });

  it('checks again for an address confirmed elsewhere and moves on once it is', async () => {
    const { backend, stable } = await openVerify('/auth/verify-email', { user: UNVERIFIED });

    screen.getByRole('button', { name: 'I have confirmed it' }).click();
    await stable();
    backend.expectOne('/api/v1/auth/me/').flush(UNVERIFIED);
    await stable();
    const note = screen.getByText(/Your address is not confirmed yet/u);
    expect(note.closest('[aria-live="polite"]')).not.toBeNull();

    screen.getByRole('button', { name: 'I have confirmed it' }).click();
    await stable();
    backend.expectOne('/api/v1/auth/me/').flush(TEST_USER);
    await stable();

    expect(heading()).toBe('Email address confirmed');
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
  });

  it('reports a failed check as an alert', async () => {
    const { backend, stable } = await openVerify('/auth/verify-email', { user: UNVERIFIED });

    screen.getByRole('button', { name: 'I have confirmed it' }).click();
    await stable();
    failWith(backend, '/api/v1/auth/me/', 'INTERNAL_ERROR', 500);
    await stable();

    expect(screen.getByRole('alert').textContent).toContain('Something went wrong on our side.');
  });

  it('shows the retry delay when new links are throttled', async () => {
    const { backend, stable } = await openVerify('/auth/verify-email', { user: UNVERIFIED });

    screen.getByRole('button', { name: 'Send a new link' }).click();
    await stable();
    failWith(backend, RESEND, 'RATE_LIMITED', 429, {}, { 'Retry-After': '1800' });
    await stable();

    expect(screen.getByRole('alert').textContent).toContain('Try again in 30 minutes.');
  });

  it('signs out when the user registered with the wrong address', async () => {
    const { backend, store, stable } = await openVerify('/auth/verify-email', {
      user: UNVERIFIED,
    });

    screen.getByRole('button', { name: 'Sign out' }).click();
    await stable();
    failWith(backend, '/api/v1/auth/logout/', 'SERVICE_UNAVAILABLE', 503);
    await stable();

    expect(store.isAuthenticated()).toBe(false);
  });

  it('tells a confirmed user there is nothing to do', async () => {
    await openVerify('/auth/verify-email', { user: TEST_USER });

    expect(heading()).toBe('Email address confirmed');
    expect(screen.getByText('Your email address is already confirmed.')).toBeTruthy();
  });

  it('asks a signed-out visitor to open the link or sign in', async () => {
    await openVerify('/auth/verify-email');

    expect(screen.getByText(/Open the link we emailed you/u)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeTruthy();
  });

  it('waits for the session restore before choosing a view', async () => {
    const page = await setupPage([{ path: 'auth/verify-email', component: VerifyEmailPage }]);
    const restored = page.store.restoreSession();
    await page.open('/auth/verify-email');

    expect(screen.getByText('Checking your session…')).toBeTruthy();
    failWith(page.backend, '/api/v1/auth/refresh/', 'AUTHENTICATION_FAILED', 401);
    await restored;
    await page.stable();

    expect(screen.getByText(/Open the link we emailed you/u)).toBeTruthy();
    expect(TestBed.inject(Location).path()).toBe('/auth/verify-email');
  });
});
