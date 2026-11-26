import { type ApiError, apiErrorMessage } from '../../core/http/api-error';

/** User-facing message for a failed call, with the wait time when the server sent one. */
export function errorMessage(error: ApiError): string {
  if (error.reason === 'RATE_LIMITED' && error.retryAfterSeconds !== null) {
    const seconds = Math.max(1, error.retryAfterSeconds);
    return $localize`:@@workspaces.error.rateLimitedFor:Too many attempts. Try again in ${seconds}:seconds: seconds.`;
  }
  return apiErrorMessage(error);
}

/** True when the server rejected `field` in a validation error. */
export function hasFieldError(error: ApiError | null, field: string): boolean {
  if (error?.reason !== 'INVALID_PAYLOAD') {
    return false;
  }
  return (error.fieldErrors[field]?.length ?? 0) > 0;
}

/**
 * True when the failure means the caller's role or membership changed under them, so the
 * workspace (and with it every role check in the interface) has to be loaded again.
 */
export function isAccessChange(error: ApiError): boolean {
  return error.reason === 'FORBIDDEN' || error.reason === 'NOT_FOUND';
}

/**
 * True when the account changed while the call was running. Its result belongs to another
 * session: it is neither shown nor applied, and the data is read again instead.
 */
export function isSuperseded(error: ApiError): boolean {
  return error.reason === 'SESSION_CHANGED';
}
