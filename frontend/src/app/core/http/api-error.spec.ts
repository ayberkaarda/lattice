import { HttpErrorResponse, HttpHeaders } from '@angular/common/http';

import { API_REASONS, ApiError, apiErrorMessage, isReason, toApiError } from './api-error';
import type { Reason } from './api-schema';

const ALL_REASONS: readonly Reason[] = [
  'VERSION_CONFLICT',
  'SUBTREE_CHANGED',
  'UNDO_CONFLICT',
  'IDEMPOTENCY_MISMATCH',
  'LAST_OWNER',
  'ALREADY_MEMBER',
  'INACTIVE_USER',
  'NOT_FOUND',
  'NOTHING_TO_UNDO',
  'NODE_DELETED',
  'PARENT_DELETED',
  'CYCLE',
  'INVALID_ANCHOR',
  'ROOT_IMMUTABLE',
  'INVALID_PAYLOAD',
  'LIMIT_EXCEEDED',
  'FORBIDDEN',
  'MAP_ARCHIVED',
  'RATE_LIMITED',
  'STALE_MAP',
  'MALFORMED_REQUEST',
  'NOT_AUTHENTICATED',
  'AUTHENTICATION_FAILED',
  'INVALID_CREDENTIALS',
  'INVALID_TOKEN',
  'CSRF_FAILED',
  'EMAIL_NOT_VERIFIED',
  'METHOD_NOT_ALLOWED',
  'NOT_ACCEPTABLE',
  'UNSUPPORTED_MEDIA_TYPE',
  'INTERNAL_ERROR',
  'SERVICE_UNAVAILABLE',
];

function problemResponse(reason: string, status = 409, headers?: HttpHeaders): HttpErrorResponse {
  return new HttpErrorResponse({
    status,
    url: '/api/v1/workspaces/',
    headers: headers ?? new HttpHeaders({ 'Content-Type': 'application/problem+json' }),
    error: {
      type: `urn:lattice:problem:${reason.toLowerCase()}`,
      title: `Title ${reason}`,
      status,
      detail: `Detail ${reason}`,
      reason,
      instance: '/api/v1/workspaces/',
    },
  });
}

describe('API_REASONS', () => {
  it('lists exactly the reasons of the contract', () => {
    expect([...API_REASONS].sort()).toEqual([...ALL_REASONS].sort());
  });
});

describe('toApiError', () => {
  it.each(ALL_REASONS)('maps a Problem Details response with reason %s', (reason) => {
    const error = toApiError(problemResponse(reason));

    expect(error).toBeInstanceOf(ApiError);
    expect(error.reason).toBe(reason);
    expect(error.status).toBe(409);
    expect(error.title).toBe(`Title ${reason}`);
    expect(error.detail).toBe(`Detail ${reason}`);
    expect(error.message).toBe(`Detail ${reason}`);
    expect(error.type).toBe(`urn:lattice:problem:${reason.toLowerCase()}`);
    expect(error.instance).toBe('/api/v1/workspaces/');
    expect(error.retryable).toBe(reason === 'SERVICE_UNAVAILABLE');
    expect(apiErrorMessage(error)).not.toBe(apiErrorMessage('UNEXPECTED_RESPONSE'));
    expect(apiErrorMessage(error).length).toBeGreaterThan(0);
  });

  it('gives every reason its own localized message', () => {
    const messages = new Set(ALL_REASONS.map((reason) => apiErrorMessage(reason)));

    expect(messages.size).toBe(ALL_REASONS.length);
  });

  it('explains a deactivated account in words', () => {
    expect(apiErrorMessage('INACTIVE_USER')).toContain('deactivated');
  });

  it('keeps field errors and drops malformed entries', () => {
    const response = new HttpErrorResponse({
      status: 400,
      error: {
        title: 'Invalid',
        detail: 'Invalid payload.',
        status: 400,
        type: 'urn:lattice:problem:invalid-payload',
        reason: 'INVALID_PAYLOAD',
        errors: {
          email: ['Enter a valid email address.', 7],
          'profile.name': ['Too long.'],
          bad: 'x',
        },
      },
    });

    const error = toApiError(response);

    expect(error.fieldErrors).toEqual({
      email: ['Enter a valid email address.'],
      'profile.name': ['Too long.'],
    });
  });

  it('ignores an errors member that is not an object', () => {
    const response = new HttpErrorResponse({
      status: 400,
      error: { reason: 'INVALID_PAYLOAD', errors: ['x'] },
    });

    const error = toApiError(response);

    expect(error.fieldErrors).toEqual({});
    expect(error.title).toBe('INVALID_PAYLOAD');
    expect(error.detail).toBe('');
    expect(error.type).toBeNull();
    expect(error.instance).toBeNull();
  });

  it('parses a Problem Details body delivered as text', () => {
    const response = new HttpErrorResponse({
      status: 409,
      error: JSON.stringify({ reason: 'LAST_OWNER', title: 'Conflict', detail: 'Keep one owner.' }),
    });

    expect(toApiError(response).reason).toBe('LAST_OWNER');
  });

  it('reads Retry-After seconds', () => {
    const limited = toApiError(
      problemResponse('RATE_LIMITED', 429, new HttpHeaders({ 'Retry-After': ' 30 ' })),
    );
    const dated = toApiError(
      problemResponse(
        'RATE_LIMITED',
        429,
        new HttpHeaders({ 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' }),
      ),
    );

    expect(limited.retryAfterSeconds).toBe(30);
    expect(dated.retryAfterSeconds).toBeNull();
  });

  it('maps a network failure to a retryable NETWORK_ERROR', () => {
    const error = toApiError(new HttpErrorResponse({ status: 0, error: null }));

    expect(error.reason).toBe('NETWORK_ERROR');
    expect(error.retryable).toBe(true);
    expect(apiErrorMessage(error)).toContain('cannot be reached');
  });

  it('maps a 503 without Problem Details to SERVICE_UNAVAILABLE', () => {
    const error = toApiError(new HttpErrorResponse({ status: 503, error: '<html>busy</html>' }));

    expect(error.reason).toBe('SERVICE_UNAVAILABLE');
    expect(error.retryable).toBe(true);
  });

  it('maps an unknown reason or a non-JSON body to UNEXPECTED_RESPONSE', () => {
    const unknownReason = toApiError(
      new HttpErrorResponse({
        status: 418,
        error: { reason: 'TEAPOT', detail: 'Short and stout.' },
      }),
    );
    const notJson = toApiError(new HttpErrorResponse({ status: 500, error: 'not json' }));
    const array = toApiError(new HttpErrorResponse({ status: 500, error: ['x'] }));

    expect(unknownReason.reason).toBe('UNEXPECTED_RESPONSE');
    expect(unknownReason.status).toBe(418);
    expect(notJson.reason).toBe('UNEXPECTED_RESPONSE');
    expect(array.reason).toBe('UNEXPECTED_RESPONSE');
    expect(notJson.retryable).toBe(false);
  });

  it('returns an existing ApiError unchanged and wraps other errors', () => {
    const existing = new ApiError({
      status: 404,
      reason: 'NOT_FOUND',
      title: 'Not found',
      detail: '',
    });

    expect(toApiError(existing)).toBe(existing);
    expect(toApiError(new Error('boom')).detail).toBe('boom');
    expect(toApiError('boom').reason).toBe('UNEXPECTED_RESPONSE');
  });
});

describe('isReason', () => {
  it('accepts only contract reasons', () => {
    expect(isReason('LAST_OWNER')).toBe(true);
    expect(isReason('NETWORK_ERROR')).toBe(false);
    expect(isReason(42)).toBe(false);
  });
});
