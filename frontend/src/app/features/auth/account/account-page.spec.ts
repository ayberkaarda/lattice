import { screen } from '@testing-library/angular';

import { accessToken, TEST_USER } from '../../../core/testing/auth-fixtures';
import { FakeChannelHub } from '../../../core/testing/session-fakes';
import { failWith, setupPage, typeInto } from '../testing/auth-testing';
import { AccountPage } from './account-page';

const ME = '/api/v1/auth/me/';
const CHANGE = '/api/v1/auth/password/change/';

async function openAccount(user = TEST_USER) {
  const page = await setupPage([{ path: 'account', component: AccountPage }], { user });
  await page.open('/account');
  return page;
}

function changePassword(current: string, next: string): void {
  typeInto(screen.getByLabelText('Current password'), current);
  typeInto(screen.getByLabelText('New password'), next);
  screen.getByRole('button', { name: 'Change password' }).click();
}

function toastText(): string {
  return document.querySelector('app-toaster')?.textContent ?? '';
}

describe('AccountPage', () => {
  it('shows the profile with the confirmed email address', async () => {
    await openAccount();

    expect(screen.getByRole('heading', { level: 1, name: 'Account settings' })).toBeTruthy();
    expect(screen.getByText('ada@example.com')).toBeTruthy();
    expect(screen.getByText('Confirmed')).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Display name').value).toBe('Ada');
    expect(screen.getByRole('button', { name: 'Save profile' }).hasAttribute('disabled')).toBe(
      true,
    );
  });

  it('points an unconfirmed user to the confirmation page', async () => {
    await openAccount({ ...TEST_USER, is_email_verified: false });

    expect(screen.getByText('Not confirmed')).toBeTruthy();
    expect(
      screen.getByRole('link', { name: 'Confirm your email address' }).getAttribute('href'),
    ).toBe('/auth/verify-email');
  });

  it('saves a new display name', async () => {
    const { backend, store, stable } = await openAccount();

    typeInto(screen.getByLabelText('Display name'), ' Ada Lovelace ');
    screen.getByRole('button', { name: 'Save profile' }).click();
    await stable();
    const request = backend.expectOne(ME);
    expect(request.request.method).toBe('PATCH');
    expect(request.request.body).toEqual({ display_name: 'Ada Lovelace' });
    request.flush({ ...TEST_USER, display_name: 'Ada Lovelace' });
    await stable();

    expect(store.user()?.display_name).toBe('Ada Lovelace');
    expect(toastText()).toContain('Your profile was saved.');
    expect(screen.getByRole('button', { name: 'Save profile' }).hasAttribute('disabled')).toBe(
      true,
    );
  });

  it('validates the display name before saving', async () => {
    const { backend, stable } = await openAccount();

    typeInto(screen.getByLabelText('Display name'), '');
    expect(screen.getByText('Enter the name others will see.')).toBeTruthy();
    screen.getByRole('button', { name: 'Save profile' }).click();
    await stable();

    expect(document.activeElement).toBe(screen.getByLabelText('Display name'));
    backend.expectNone(ME);
  });

  it.each([
    [
      { errors: { display_name: ['bad'] } },
      'This name cannot be used. Try a different one.',
      false,
    ],
    [{}, 'Some of the values are not valid.', true],
  ])('shows a rejected profile update', async (extra, message, isAlert) => {
    const { backend, stable } = await openAccount();

    typeInto(screen.getByLabelText('Display name'), 'Countess');
    screen.getByRole('button', { name: 'Save profile' }).click();
    await stable();
    failWith(backend, ME, 'INVALID_PAYLOAD', 400, extra);
    await stable();

    expect(screen.getByText(new RegExp(message, 'u'))).toBeTruthy();
    expect(screen.queryByRole('alert') !== null).toBe(isAlert);
  });

  it('changes the password, adopts the new session and clears the form', async () => {
    const { backend, store, stable } = await openAccount();

    changePassword('correct horse battery', 'an even better passphrase');
    await stable();
    const request = backend.expectOne(CHANGE);
    expect(request.request.body).toEqual({
      current_password: 'correct horse battery',
      new_password: 'an even better passphrase',
    });
    request.flush(accessToken('token-2'));
    await stable();

    expect(store.accessToken()).toBe('token-2');
    expect(screen.getByLabelText<HTMLInputElement>('Current password').value).toBe('');
    expect(screen.getByLabelText<HTMLInputElement>('New password').value).toBe('');
    expect(screen.queryByText('Enter your current password.')).toBeNull();
    expect(toastText()).toContain('Your password was changed. Other devices were signed out.');
  });

  it('checks both password fields before sending', async () => {
    const { backend, stable } = await openAccount();

    changePassword('', 'short');
    await stable();

    expect(screen.getByText('Enter your current password.')).toBeTruthy();
    expect(screen.getByText('Use at least 12 characters.')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText('Current password'));
    backend.expectNone(CHANGE);
  });

  it('marks a wrong current password on its field', async () => {
    const { backend, stable } = await openAccount();

    changePassword('not my password', 'an even better passphrase');
    await stable();
    failWith(backend, CHANGE, 'INVALID_CREDENTIALS', 400, {
      errors: { current_password: ['The current password is incorrect.'] },
    });
    await stable();

    expect(screen.getByText('Your current password is not correct.')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText('Current password'));
  });

  it('marks a rejected new password on its field', async () => {
    const { backend, stable } = await openAccount();

    changePassword('correct horse battery', 'Ada password 1');
    await stable();
    failWith(backend, CHANGE, 'INVALID_PAYLOAD', 400, {
      errors: { new_password: ['The password is too similar to the display name.'] },
    });
    await stable();

    expect(screen.getByText(/too easy to guess/u)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText('New password'));
  });

  it('shows throttling as an alert with a retry hint', async () => {
    const { backend, stable } = await openAccount();

    changePassword('correct horse battery', 'an even better passphrase');
    await stable();
    failWith(backend, CHANGE, 'RATE_LIMITED', 429, {}, { 'Retry-After': '600' });
    await stable();

    expect(screen.getByRole('alert').textContent).toContain('Try again in 10 minutes.');
  });

  it('offers a hidden username field for password managers', async () => {
    await openAccount();

    const username = document.querySelector<HTMLInputElement>('input[autocomplete="username"]');
    expect(username?.value).toBe('ada@example.com');
    expect(username?.getAttribute('aria-hidden')).toBe('true');
    expect(username?.tabIndex).toBe(-1);
  });

  it('reveals each password field on its own', async () => {
    const { stable } = await openAccount();

    const [currentToggle, newToggle] = screen.getAllByRole('button', { name: 'Show password' });
    currentToggle?.click();
    await stable();
    expect(screen.getByLabelText('Current password').getAttribute('type')).toBe('text');
    expect(screen.getByLabelText('New password').getAttribute('type')).toBe('password');

    newToggle?.click();
    await stable();
    expect(screen.getByLabelText('New password').getAttribute('type')).toBe('text');
  });

  it('starts over calmly when another tab signs in as someone else mid-save', async () => {
    const hub = new FakeChannelHub();
    const page = await setupPage([{ path: 'account', component: AccountPage }], {
      user: TEST_USER,
      hub,
    });
    await page.open('/account');
    const other = {
      ...TEST_USER,
      id: '018f2f4e-0000-7000-8000-000000000002',
      display_name: 'Grace',
    };

    typeInto(screen.getByLabelText('Display name'), 'Countess');
    screen.getByRole('button', { name: 'Save profile' }).click();
    await page.stable();
    hub.inject({
      kind: 'signed-in',
      access: 'token-b',
      accessExpiresAt: '2099-01-01T00:00:00Z',
      user: other,
    });
    await page.stable();
    page.backend.expectOne(ME).flush({ ...TEST_USER, display_name: 'Countess' });
    await page.stable();

    expect(page.store.user()?.display_name).toBe('Grace');
    expect(screen.getByLabelText<HTMLInputElement>('Display name').value).toBe('Grace');
    expect(screen.getByRole('status').textContent).toContain('Your session changed');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
