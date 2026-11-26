import { Location } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { screen } from '@testing-library/angular';

import { failWith, setupPage, typeInto } from '../testing/auth-testing';
import { CheckEmailPage } from './check-email-page';
import { RegisterPage } from './register-page';

const REGISTER = '/api/v1/auth/register/';

async function openRegister(url = '/auth/register') {
  const page = await setupPage([
    { path: 'auth/register', component: RegisterPage },
    { path: 'auth/check-email', component: CheckEmailPage },
  ]);
  await page.open(url);
  return page;
}

function fill(name: string, email: string, password: string): void {
  typeInto(screen.getByLabelText('Your name'), name);
  typeInto(screen.getByLabelText('Email address'), email);
  typeInto(screen.getByLabelText('Password'), password);
}

function submit(): void {
  screen.getByRole('button', { name: 'Create account' }).click();
}

describe('RegisterPage', () => {
  it('explains the password rule before anything is typed', async () => {
    await openRegister();

    const password = screen.getByLabelText('Password');
    const hint = screen.getByText(/At least 12 characters/u);
    expect(password.getAttribute('aria-describedby')).toContain(hint.id);
    expect(password.getAttribute('autocomplete')).toBe('new-password');
  });

  it.each([
    ['', 'Enter the name others will see.'],
    ['   ', 'Enter a name, not only spaces.'],
    ['Ada​Lovelace', 'Remove invisible or control characters.'],
    ['x'.repeat(101), 'Use at most 100 characters.'],
  ])('validates the name %j', async (name, message) => {
    const { backend, stable } = await openRegister();

    fill(name, 'ada@example.com', 'correct horse battery');
    submit();
    await stable();

    expect(screen.getByText(message)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText('Your name'));
    backend.expectNone(REGISTER);
  });

  it.each([
    ['short1', 'Use at least 12 characters.'],
    ['123456789012', 'Add letters or symbols; a password cannot be only numbers.'],
    ['', 'Choose a password.'],
  ])('applies the server password policy to %j', async (password, message) => {
    const { backend, stable } = await openRegister();

    fill('Ada', 'ada@example.com', password);
    submit();
    await stable();

    expect(screen.getByText(message)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText('Password'));
    backend.expectNone(REGISTER);
  });

  it('shows a field error only after the field was left', async () => {
    await openRegister();

    const password = screen.getByLabelText('Password');
    password.focus();
    expect(screen.queryByText('Choose a password.')).toBeNull();
    typeInto(password, 'short');
    expect(await screen.findByText('Use at least 12 characters.')).toBeTruthy();
  });

  it('creates the account and continues to the inbox page with the return URL', async () => {
    const { backend, router, stable } = await openRegister(
      '/auth/register?returnUrl=%2Fworkspaces',
    );

    fill(' Ada Lovelace ', 'ada@example.com ', 'correct horse battery');
    submit();
    await stable();
    const request = backend.expectOne(REGISTER);
    expect(request.request.body).toEqual({
      display_name: 'Ada Lovelace',
      email: 'ada@example.com',
      password: 'correct horse battery',
    });
    request.flush({ detail: 'If the address can be used, a message is on its way.' });
    await stable();

    expect(router.url).toBe('/auth/check-email?returnUrl=%2Fworkspaces');
    expect(screen.getByRole('heading', { level: 1, name: 'Check your inbox' })).toBeTruthy();
    expect(screen.getByText('ada@example.com')).toBeTruthy();
    expect(screen.getByText(/Keep this tab open/u)).toBeTruthy();
    expect(TestBed.inject(Location).getState()).toMatchObject({ email: 'ada@example.com' });
  });

  it('puts a rejected password on the password field and focuses it', async () => {
    const { backend, stable } = await openRegister();

    fill('Ada', 'ada@example.com', 'password1234');
    submit();
    await stable();
    failWith(backend, REGISTER, 'INVALID_PAYLOAD', 400, {
      errors: { password: ['This password is too common.'] },
    });
    await stable();

    expect(screen.getByText(/This password is too easy to guess/u)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText('Password'));
    expect(screen.queryByRole('alert')).toBeNull();

    typeInto(screen.getByLabelText('Password'), 'a far better passphrase');
    expect(screen.queryByText(/This password is too easy to guess/u)).toBeNull();
  });

  it('maps rejected name and email fields to their own messages', async () => {
    const { backend, stable } = await openRegister();

    fill('Ada', 'ada@example.com', 'correct horse battery');
    submit();
    await stable();
    failWith(backend, REGISTER, 'INVALID_PAYLOAD', 400, {
      errors: { display_name: ['bad'], email: ['bad'] },
    });
    await stable();

    expect(screen.getByText('This name cannot be used. Try a different one.')).toBeTruthy();
    expect(screen.getByText('Check this email address and try again.')).toBeTruthy();
  });

  it('shows a general alert for an invalid payload without known fields', async () => {
    const { backend, stable } = await openRegister();

    fill('Ada', 'ada@example.com', 'correct horse battery');
    submit();
    await stable();
    failWith(backend, REGISTER, 'INVALID_PAYLOAD', 400, { errors: { other: ['bad'] } });
    await stable();

    expect(screen.getByRole('alert').textContent).toContain('Some of the values are not valid.');
  });

  it.each([
    ['RATE_LIMITED', 429, { 'Retry-After': '45' }, 'Too many attempts. Try again in 45 seconds.'],
    ['RATE_LIMITED', 429, {}, 'Too many attempts. Wait a moment and try again.'],
    ['SERVICE_UNAVAILABLE', 503, {}, 'Lattice is temporarily unavailable.'],
  ] as const)('shows %s (%i) as an alert', async (reason, status, headers, message) => {
    const { backend, stable } = await openRegister();

    fill('Ada', 'ada@example.com', 'correct horse battery');
    submit();
    await stable();
    failWith(backend, REGISTER, reason, status, {}, headers);
    await stable();

    expect(screen.getByRole('alert').textContent).toContain(message);
  });

  it('links back to sign in with the return URL', async () => {
    await openRegister('/auth/register?returnUrl=%2Fworkspaces%2Fteam');

    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe(
      '/auth/login?returnUrl=%2Fworkspaces%2Fteam',
    );
  });
});

describe('RegisterPage password visibility', () => {
  it('reveals the password on request', async () => {
    const { stable } = await openRegister();

    screen.getByRole('button', { name: 'Show password' }).click();
    await stable();

    expect(screen.getByLabelText('Password').getAttribute('type')).toBe('text');
  });
});

describe('CheckEmailPage', () => {
  it('ignores navigation state without a usable email address', async () => {
    const page = await setupPage([{ path: 'auth/check-email', component: CheckEmailPage }]);
    await page.router.navigateByUrl('/auth/check-email?returnUrl=%2Fworkspaces', {
      state: { email: 42 },
    });
    await page.stable();

    expect(screen.getByText(/We sent you a message/u)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to sign in' }).getAttribute('href')).toBe(
      '/auth/login?returnUrl=%2Fworkspaces',
    );
  });

  it('works without navigation state and never claims an account exists', async () => {
    const page = await setupPage([{ path: 'auth/check-email', component: CheckEmailPage }]);
    await page.open('/auth/check-email?returnUrl=%2F%2Fevil.example');

    expect(screen.getByText(/We sent you a message/u)).toBeTruthy();
    expect(screen.getByText(/If this address already has an account/u)).toBeTruthy();
    expect(screen.queryByText(/Keep this tab open/u)).toBeNull();
    expect(screen.getByRole('link', { name: 'Go to sign in' }).getAttribute('href')).toBe(
      '/auth/login',
    );
  });
});
