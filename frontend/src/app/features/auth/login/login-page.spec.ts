import { screen } from '@testing-library/angular';

import { loginResponse, TEST_USER } from '../../../core/testing/auth-fixtures';
import { failWith, setupPage, typeInto } from '../testing/auth-testing';
import { LoginPage } from './login-page';

const LOGIN = '/api/v1/auth/login/';

async function openLogin(url = '/auth/login') {
  const page = await setupPage([{ path: 'auth/login', component: LoginPage }]);
  await page.open(url);
  return page;
}

function fillCredentials(email = 'ada@example.com', password = 'correct horse battery'): void {
  typeInto(screen.getByLabelText('Email address'), email);
  typeInto(screen.getByLabelText('Password'), password);
}

function submit(): void {
  screen.getByRole('button', { name: 'Sign in' }).click();
}

describe('LoginPage', () => {
  it('renders a labelled sign-in form inside a page heading', async () => {
    await openLogin();

    expect(screen.getByRole('heading', { level: 1, name: 'Sign in to Lattice' })).toBeTruthy();
    expect(screen.getByLabelText('Email address').getAttribute('autocomplete')).toBe('username');
    expect(screen.getByLabelText('Password').getAttribute('type')).toBe('password');
    expect(screen.getByRole('link', { name: 'Forgot your password?' }).getAttribute('href')).toBe(
      '/auth/forgot-password',
    );
  });

  it('shows inline errors and focuses the first invalid field when submitted empty', async () => {
    const { backend, stable } = await openLogin();

    submit();
    await stable();

    expect(screen.getByText('Enter your email address.')).toBeTruthy();
    expect(screen.getByText('Enter your password.')).toBeTruthy();
    const email = screen.getByLabelText('Email address');
    expect(email.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(email);
    backend.expectNone(LOGIN);
  });

  it('rejects a malformed email address before sending anything', async () => {
    const { backend, stable } = await openLogin();

    fillCredentials('ada@', 'whatever it is');
    submit();
    await stable();

    expect(screen.getByText('Enter an email address like name@example.com.')).toBeTruthy();
    backend.expectNone(LOGIN);
  });

  it('signs in and opens the return URL, keeping its fragment', async () => {
    const { backend, router, store, stable } = await openLogin(
      '/auth/login?returnUrl=%2Finvitations%2Faccept%23token%3Dabc',
    );

    fillCredentials(' ada@example.com ');
    submit();
    await stable();
    const request = backend.expectOne(LOGIN);
    expect(request.request.body).toEqual({
      email: 'ada@example.com',
      password: 'correct horse battery',
    });
    request.flush(loginResponse('token-1'));
    await stable();

    expect(store.user()).toEqual(TEST_USER);
    expect(router.url).toBe('/invitations/accept#token=abc');
  });

  it('opens the workspace list when the return URL is missing or points elsewhere', async () => {
    const { backend, router, stable } = await openLogin(
      '/auth/login?returnUrl=https%3A%2F%2Fevil.example',
    );

    fillCredentials();
    submit();
    await stable();
    backend.expectOne(LOGIN).flush(loginResponse('token-1'));
    await stable();

    expect(router.url).toBe('/workspaces');
  });

  it('shows the same message for any wrong email or password', async () => {
    const { backend, stable } = await openLogin();

    fillCredentials();
    submit();
    await stable();
    failWith(backend, LOGIN, 'INVALID_CREDENTIALS', 401);
    await stable();

    expect(screen.getByRole('alert').textContent).toContain(
      'The email address or password is not correct.',
    );
  });

  it('tells a throttled user when to try again', async () => {
    const { backend, stable } = await openLogin();

    fillCredentials();
    submit();
    await stable();
    failWith(backend, LOGIN, 'RATE_LIMITED', 429, {}, { 'Retry-After': '300' });
    await stable();

    expect(screen.getByRole('alert').textContent).toContain(
      'Too many attempts. Try again in 5 minutes.',
    );
  });

  it('explains a temporary outage and lets the user send the form again', async () => {
    const { backend, router, stable } = await openLogin();

    fillCredentials();
    submit();
    await stable();
    failWith(backend, LOGIN, 'SERVICE_UNAVAILABLE', 503);
    await stable();
    expect(screen.getByRole('alert').textContent).toContain('temporarily unavailable');

    submit();
    await stable();
    backend.expectOne(LOGIN).flush(loginResponse('token-1'));
    await stable();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(router.url).toBe('/workspaces');
  });

  it('keeps the submit button focusable and busy while signing in', async () => {
    const { backend, stable } = await openLogin();

    fillCredentials();
    const button = screen.getByRole('button', { name: 'Sign in' });
    button.focus();
    button.click();
    await stable();

    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(button);
    button.click();
    await stable();
    backend.expectOne(LOGIN).flush(loginResponse('token-1'));
    await stable();
  });

  it('can be used with the keyboard alone', async () => {
    const { stable } = await openLogin();

    const form = screen.getByRole('button', { name: 'Sign in' }).closest('form');
    expect(form).not.toBeNull();
    const focusables = Array.from(
      (form as HTMLElement).querySelectorAll<HTMLElement>('input, button, a, [tabindex]'),
    );
    expect(focusables.length).toBeGreaterThanOrEqual(4);
    for (const element of focusables) {
      expect(Number(element.getAttribute('tabindex') ?? '0')).toBeGreaterThanOrEqual(0);
    }
    expect(screen.getByRole('button', { name: 'Sign in' }).getAttribute('type')).toBe('submit');

    const toggle = screen.getByRole('button', { name: 'Show password' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    toggle.click();
    await stable();
    expect(screen.getByLabelText('Password').getAttribute('type')).toBe('text');
    expect(screen.getByRole('button', { name: 'Show password' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
  });

  it('passes the return URL on to the registration page', async () => {
    await openLogin('/auth/login?returnUrl=%2Fworkspaces%2Fteam');

    expect(screen.getByRole('link', { name: 'Create an account' }).getAttribute('href')).toBe(
      '/auth/register?returnUrl=%2Fworkspaces%2Fteam',
    );
  });
});
