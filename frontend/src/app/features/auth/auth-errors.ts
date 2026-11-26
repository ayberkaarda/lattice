import type { ReadonlyFieldTree, ValidationError } from '@angular/forms/signals';

import {
  type ApiError,
  type ApiErrorReason,
  apiErrorMessage,
  toApiError,
} from '../../core/http/api-error';

/** A failed request as an auth page shows it. */
export interface Failure {
  readonly reason: ApiErrorReason;
  /** Localized sentence for the alert. */
  readonly message: string;
  /** True when sending the same request again later may succeed (503, network). */
  readonly retryable: boolean;
  /**
   * `info` when nothing failed as such: the session changed (another tab signed in or out) while
   * the request ran, so its result was discarded. Everything else is an `error`.
   */
  readonly tone: 'error' | 'info';
}

/** Page-specific wording that replaces the generic message for some reasons. */
export type FailureMessages = Partial<Readonly<Record<ApiErrorReason, string>>>;

/**
 * "in 5 minutes" style text for a Retry-After delay, rounded up to whole seconds, minutes or
 * hours and formatted for `locale`.
 */
export function retryDelayText(seconds: number, locale: string): string {
  const format = new Intl.RelativeTimeFormat(locale, { numeric: 'always' });
  if (seconds < 60) {
    return format.format(Math.max(1, Math.ceil(seconds)), 'second');
  }
  if (seconds < 3600) {
    return format.format(Math.ceil(seconds / 60), 'minute');
  }
  return format.format(Math.ceil(seconds / 3600), 'hour');
}

/** Maps any caught error to the alert an auth page shows. */
export function describeFailure(
  caught: unknown,
  locale: string,
  messages: FailureMessages = {},
): Failure {
  const error = toApiError(caught);
  return {
    reason: error.reason,
    message: messageFor(error, locale, messages),
    retryable: error.retryable,
    tone: error.reason === 'SESSION_CHANGED' ? 'info' : 'error',
  };
}

function messageFor(error: ApiError, locale: string, messages: FailureMessages): string {
  if (error.reason === 'RATE_LIMITED' && error.retryAfterSeconds !== null) {
    const when = retryDelayText(error.retryAfterSeconds, locale);
    return $localize`:@@auth.error.rateLimitedRetry:Too many attempts. Try again ${when}:WHEN:.`;
  }
  return messages[error.reason] ?? apiErrorMessage(error);
}

/** Where a server field error is shown, and the localized message to show there. */
export interface ServerFieldTarget {
  readonly fieldTree: ReadonlyFieldTree<unknown>;
  readonly message: string;
}

/**
 * Turns the per-field errors of an `INVALID_PAYLOAD` (or a field-bound `INVALID_CREDENTIALS`)
 * answer into signal-form errors on the matching fields. Fields without a target are ignored;
 * the caller shows the general alert for those.
 */
export function serverFieldErrors(
  caught: unknown,
  targets: Readonly<Record<string, ServerFieldTarget>>,
): ValidationError.WithOptionalFieldTree[] {
  const error = toApiError(caught);
  const errors: ValidationError.WithOptionalFieldTree[] = [];
  for (const [field, messages] of Object.entries(error.fieldErrors)) {
    const target = targets[field];
    if (target !== undefined && messages.length > 0) {
      errors.push({ kind: 'server', message: target.message, fieldTree: target.fieldTree });
    }
  }
  return errors;
}
