import { type HttpInterceptorFn } from '@angular/common/http';
import { InjectionToken, inject } from '@angular/core';
import { catchError, retry, throwError, timer } from 'rxjs';

import { toApiError } from './api-error';
import { ApiUrl } from './api-url';

/** Automatic retries of safe API requests that failed with a retryable error. */
export interface RetryPolicy {
  /** Maximum number of retries after the first attempt. */
  readonly retries: number;
  /** Delay before retry `attempt` (1-based), in milliseconds. */
  readonly delayMs: (attempt: number) => number;
}

export const API_RETRY_POLICY = new InjectionToken<RetryPolicy>('API_RETRY_POLICY', {
  providedIn: 'root',
  factory: () => ({ retries: 2, delayMs: (attempt) => 500 * 2 ** (attempt - 1) }),
});

const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Maps every HTTP failure to a typed `ApiError` (RFC 9457 Problem Details with the contract's
 * `reason`). Safe API requests that fail with a retryable error (503 `SERVICE_UNAVAILABLE` or a
 * network error) are retried with backoff first; writes are never retried automatically.
 */
export const problemDetailsInterceptor: HttpInterceptorFn = (request, next) => {
  const policy = inject(API_RETRY_POLICY);
  const retrySafe = SAFE_METHODS.has(request.method) && inject(ApiUrl).isApiRequest(request.url);
  return next(request).pipe(
    retry({
      count: retrySafe ? policy.retries : 0,
      delay: (error: unknown, attempt) => {
        const apiError = toApiError(error);
        return apiError.retryable ? timer(policy.delayMs(attempt)) : throwError(() => apiError);
      },
    }),
    catchError((error: unknown) => throwError(() => toApiError(error))),
  );
};
