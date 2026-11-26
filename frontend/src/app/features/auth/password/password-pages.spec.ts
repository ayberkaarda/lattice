import { Location } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { screen } from '@testing-library/angular';

import { TEST_USER } from '../../../core/testing/auth-fixtures';
import { failWith, type PageOptions, setupPage, typeInto } from '../testing/auth-testing';
import { ForgotPasswordPage } from './forgot-password-page';
import { ResetPasswordPage } from './reset-password-page';

const REQUEST = '/api/v1/auth/password-reset/request/';
const CONFIRM = '/api/v1/auth/password-reset/confirm/';

function heading(): HTMLElement {
  return screen.getByRole('heading', { level: 1 });
}

describe('ForgotPasswordPage', () => {
  async function openForgot() {
    const page = await setupPage([{ path: 'auth/forgot-password', component: ForgotPasswordPage }]);
    await page.open('/auth/forgot-password');
    return page;
  }

  function submit(): void {
    screen.getByRole('button', { name: 'Send reset link' }).click();
  }

  it('validates the email address and focuses it', async () => {
    const { backend, stable } = await openForgot();

    submit();
    await stable();

    expect(screen.getByText('Enter your email address.')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText('Email address'));
    backend.expectNone(REQUEST);
  });

  it('confirms with wording that does not reveal whether the account exists', async () => {
    const { backend, stable } = await openForgot();

    typeInto(screen.getByLabelText('Email address'), 'someone@example.com');
    submit();
    await stable();
    const request = backend.expectOne(REQUEST);
    expect(request.request.body).toEqual({ email: 'someone@example.com' });
    request.flush({ detail: 'If the address has an account, a message is on its way.' });
    await stable();

    expect(heading().textContent).toBe('Check your inbox');
    expect(document.activeElement).toBe(heading());
    expect(screen.getByText(/belongs to a Lattice account/u).textContent).toContain(
      'someone@example.com',
    );
    expect(screen.getByRole('link', { name: 'Back to sign in' }).getAttribute('href')).toBe(
      '/auth/login',
    );
  });

  it.each([
    ['RATE_LIMITED', 429, { 'Retry-After': '3600' }, 'Try again in 1 hour.'],
    ['SERVICE_UNAVAILABLE', 503, {}, 'temporarily unavailable'],
  ] as const)('shows %s as an alert and keeps the form', async (reason, status, headers, text) => {
    const { backend, stable } = await openForgot();

    typeInto(screen.getByLabelText('Email address'), 'someone@example.com');
    submit();
    await stable();
    failWith(backend, REQUEST, reason, status, {}, headers);
    await stable();

    expect(screen.getByRole('alert').textContent).toContain(text);
    expect(screen.getByLabelText('Email address')).toBeTruthy();
  });
});

describe('ResetPasswordPage', () => {
  async function openReset(
    url = '/auth/reset-password#token=reset-token',
    options: PageOptions = {},
  ) {
    const page = await setupPage(
      [{ path: 'auth/reset-password', component: ResetPasswordPage }],
      options,
    );
    await page.open(url);
    return page;
  }

  function choose(password: string): void {
    typeInto(screen.getByLabelText('New password'), password);
    screen.getByRole('button', { name: 'Set new password' }).click();
  }

  it('takes the token from the fragment and removes it from the address bar', async () => {
    await openReset();

    expect(heading().textContent).toBe('Choose a new password');
    expect(TestBed.inject(Location).path(true)).toBe('/auth/reset-password');
  });

  it('reveals the new password on request', async () => {
    const { stable } = await openReset();

    screen.getByRole('button', { name: 'Show password' }).click();
    await stable();

    expect(screen.getByLabelText('New password').getAttribute('type')).toBe('text');
  });

  it('explains an incomplete link instead of showing the form', async () => {
    await openReset('/auth/reset-password');

    expect(heading().textContent).toBe('This link is incomplete');
    expect(screen.getByRole('link', { name: 'Get a new link' }).getAttribute('href')).toBe(
      '/auth/forgot-password',
    );
  });

  it('checks the password policy before sending', async () => {
    const { backend, stable } = await openReset();

    choose('123456789012345');
    await stable();

    expect(
      screen.getByText('Add letters or symbols; a password cannot be only numbers.'),
    ).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText('New password'));
    backend.expectNone(CONFIRM);
  });

  it('sets the password, signs this tab out and moves focus to the result', async () => {
    const { backend, store, stable } = await openReset(undefined, { user: TEST_USER });

    choose('correct horse battery');
    await stable();
    const request = backend.expectOne(CONFIRM);
    expect(request.request.body).toEqual({
      token: 'reset-token',
      new_password: 'correct horse battery',
    });
    request.flush(null, { status: 204, statusText: 'No Content' });
    await stable();

    expect(heading().textContent).toBe('Password changed');
    expect(document.activeElement).toBe(heading());
    expect(store.isAuthenticated()).toBe(false);
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/auth/login');
  });

  it.each([
    ['INVALID_TOKEN', {}],
    ['INVALID_PAYLOAD', { errors: { token: ['Invalid.'] } }],
  ] as const)('shows the expired-link view for %s', async (reason, extra) => {
    const { backend, stable } = await openReset();

    choose('correct horse battery');
    await stable();
    failWith(backend, CONFIRM, reason, 400, extra);
    await stable();

    expect(heading().textContent).toBe('This link no longer works');
    expect(document.activeElement).toBe(heading());
  });

  it('shows a rejected password on the field', async () => {
    const { backend, stable } = await openReset();

    choose('password1234');
    await stable();
    failWith(backend, CONFIRM, 'INVALID_PAYLOAD', 400, {
      errors: { new_password: ['This password is too common.'] },
    });
    await stable();

    expect(screen.getByText(/too easy to guess/u)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText('New password'));
  });

  it.each([
    ['RATE_LIMITED', 429, { 'Retry-After': '61' }, 'Try again in 2 minutes.'],
    ['SERVICE_UNAVAILABLE', 503, {}, 'temporarily unavailable'],
  ] as const)('shows %s as an alert', async (reason, status, headers, text) => {
    const { backend, stable } = await openReset();

    choose('correct horse battery');
    await stable();
    failWith(backend, CONFIRM, reason, status, {}, headers);
    await stable();

    expect(screen.getByRole('alert').textContent).toContain(text);
  });
});
