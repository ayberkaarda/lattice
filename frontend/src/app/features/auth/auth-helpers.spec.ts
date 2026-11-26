import { HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Location } from '@angular/common';
import { form } from '@angular/forms/signals';

import { RETURN_URL_PARAM } from '../../core/auth/auth-routes';
import { ApiError } from '../../core/http/api-error';
import { describeFailure, retryDelayText, serverFieldErrors } from './auth-errors';
import { focusFirstInvalid, visibleError } from './auth-forms';
import { returnUrlQuery } from './auth-paths';
import {
  displayNameRules,
  emailRules,
  hasControlCharacters,
  isEntirelyNumeric,
  newPasswordRules,
} from './auth-rules';
import { dropUrlFragment, readFragmentToken, TOKEN_MAX_LENGTH } from './fragment-token';
import { setupPage } from './testing/auth-testing';

function apiError(reason: ApiError['reason'], status: number, extra: object = {}): ApiError {
  return new ApiError({ status, reason, title: reason, detail: reason, ...extra });
}

describe('retryDelayText', () => {
  it.each([
    [0, 'in 1 second'],
    [1.2, 'in 2 seconds'],
    [59, 'in 59 seconds'],
    [60, 'in 1 minute'],
    [61, 'in 2 minutes'],
    [3600, 'in 1 hour'],
    [5400, 'in 2 hours'],
  ])('formats %d seconds as %j', (seconds, text) => {
    expect(retryDelayText(seconds, 'en-US')).toBe(text);
  });

  it('follows the locale', () => {
    expect(retryDelayText(120, 'de')).toBe('in 2 Minuten');
  });
});

describe('describeFailure', () => {
  it('uses the retry delay for throttled requests', () => {
    const failure = describeFailure(apiError('RATE_LIMITED', 429, { retryAfterSeconds: 30 }), 'en');

    expect(failure).toEqual({
      reason: 'RATE_LIMITED',
      message: 'Too many attempts. Try again in 30 seconds.',
      retryable: false,
      tone: 'error',
    });
  });

  it('prefers page wording, then the shared message', () => {
    const invalid = apiError('INVALID_TOKEN', 400);

    expect(describeFailure(invalid, 'en', { INVALID_TOKEN: 'Custom.' }).message).toBe('Custom.');
    expect(describeFailure(invalid, 'en').message).toBe('This link is invalid or has expired.');
  });

  it('treats a superseded request as information, not as an error', () => {
    const failure = describeFailure(apiError('SESSION_CHANGED', 0), 'en');

    expect(failure).toMatchObject({ tone: 'info', retryable: false });
    expect(failure.message).toContain('Your session changed');
    expect(describeFailure(apiError('UNEXPECTED_RESPONSE', 200), 'en').tone).toBe('error');
  });

  it('maps raw HTTP failures and marks transient ones as retryable', () => {
    const offline = new HttpErrorResponse({ status: 0, headers: new HttpHeaders() });

    expect(describeFailure(offline, 'en')).toMatchObject({
      reason: 'NETWORK_ERROR',
      retryable: true,
    });
  });
});

describe('serverFieldErrors', () => {
  it('puts known fields on their targets and ignores the rest', () => {
    TestBed.runInInjectionContext(() => {
      const fields = form(signal({ password: '' }));
      const error = apiError('INVALID_PAYLOAD', 400, {
        fieldErrors: { password: ['Too common.'], other: ['x'], empty: [] },
      });

      const errors = serverFieldErrors(error, {
        password: { fieldTree: fields.password, message: 'Policy.' },
        empty: { fieldTree: fields.password, message: 'Unused.' },
      });

      expect(errors).toEqual([{ kind: 'server', message: 'Policy.', fieldTree: fields.password }]);
    });
  });
});

describe('form rules', () => {
  function setup() {
    return TestBed.runInInjectionContext(() => {
      const model = signal({ name: '', email: '', password: '' });
      const fields = form(model, (path) => {
        displayNameRules(path.name);
        emailRules(path.email);
        newPasswordRules(path.password);
      });
      return { model, fields };
    });
  }

  it('hides errors until a field is touched, then shows the first one', () => {
    const { fields } = setup();

    expect(visibleError(fields.email)).toBeNull();
    fields.email().markAsTouched();
    expect(visibleError(fields.email)).toBe('Enter your email address.');
  });

  it('accepts a valid model', () => {
    const { model, fields } = setup();

    model.set({ name: 'Ada', email: 'ada@example.com', password: 'correct horse battery' });

    expect(fields().valid()).toBe(true);
  });

  it('rejects an over-long email address', () => {
    const { model, fields } = setup();

    const domain = Array.from({ length: 5 }, () => 'd'.repeat(60)).join('.');
    model.update((value) => ({ ...value, email: `ada@${domain}.com` }));

    expect(
      fields
        .email()
        .errors()
        .map((error) => error.message),
    ).toContain('Use an email address of at most 254 characters.');
  });

  it('rejects an over-long password', () => {
    const { model, fields } = setup();

    model.update((value) => ({ ...value, password: 'a'.repeat(1025) }));
    fields.password().markAsTouched();

    expect(visibleError(fields.password)).toBe('Use at most 1024 characters.');
  });

  it('focuses nothing when every field is valid', () => {
    const { model, fields } = setup();
    model.set({ name: 'Ada', email: 'ada@example.com', password: 'correct horse battery' });
    const before = document.activeElement;

    focusFirstInvalid([fields.name, fields.email, fields.password]);

    expect(document.activeElement).toBe(before);
  });

  it.each([
    ['123456789012', true],
    ['12345678901a', false],
    ['', false],
  ])('treats %j as numeric: %s', (value, numeric) => {
    expect(isEntirelyNumeric(value)).toBe(numeric);
  });

  it.each([
    ['Ada', false],
    ['Ada\u0007', true],
    ['Ada‍', true],
    ['Şeyma Çağlar', false],
  ])('detects control characters in %j: %s', (value, found) => {
    expect(hasControlCharacters(value)).toBe(found);
  });
});

describe('readFragmentToken', () => {
  it.each([
    ['token=abc_DEF-123', 'abc_DEF-123'],
    ['other=1&token=xyz', 'xyz'],
    ['token=%20padded%20', 'padded'],
    ['token=', null],
    ['other=1', null],
    ['token=has space', null],
    ['token=<script>', null],
    [`token=${'a'.repeat(TOKEN_MAX_LENGTH + 1)}`, null],
    ['', null],
    [null, null],
    [undefined, null],
  ])('reads %j as %j', (fragment, token) => {
    expect(readFragmentToken(fragment)).toBe(token);
  });
});

describe('returnUrlQuery', () => {
  it('keeps a safe in-app return URL', () => {
    expect(returnUrlQuery('/workspaces/team#x')).toEqual({
      [RETURN_URL_PARAM]: '/workspaces/team#x',
    });
  });

  it.each([undefined, null, 'https://evil.example', '//evil.example', '/\\evil'])(
    'drops %j',
    (value) => {
      expect(returnUrlQuery(value)).toEqual({});
    },
  );
});

describe('dropUrlFragment', () => {
  it('removes the fragment after render when no navigation is running', async () => {
    const page = await setupPage([]);
    await page.open('/somewhere?keep=1#token=abc');

    TestBed.runInInjectionContext(() => {
      dropUrlFragment();
    });
    await page.stable();

    expect(TestBed.inject(Location).path(true)).toBe('/somewhere?keep=1');
  });

  it('leaves a URL without a fragment alone', async () => {
    const page = await setupPage([]);
    await page.open('/somewhere');
    const replace = vi.spyOn(TestBed.inject(Location), 'replaceState');

    TestBed.runInInjectionContext(() => {
      dropUrlFragment();
    });
    await page.stable();

    expect(replace).not.toHaveBeenCalled();
  });
});
