import { HttpErrorResponse } from '@angular/common/http';

import type { Reason } from './api-schema';

/**
 * Reasons the client assigns itself: no Problem Details answer (`NETWORK_ERROR`,
 * `UNEXPECTED_RESPONSE`), or a response that arrived after the session it belonged to had
 * ended or changed account (`SESSION_CHANGED`; its result is discarded).
 */
export type ClientReason = 'NETWORK_ERROR' | 'UNEXPECTED_RESPONSE' | 'SESSION_CHANGED';

const CLIENT_REASONS: ReadonlySet<string> = new Set<ClientReason>([
  'NETWORK_ERROR',
  'UNEXPECTED_RESPONSE',
  'SESSION_CHANGED',
]);

/** Every reason an {@link ApiError} can carry: the contract's enum plus the client reasons. */
export type ApiErrorReason = Reason | ClientReason;

const REASON_MESSAGES: Readonly<Record<ApiErrorReason, string>> = {
  VERSION_CONFLICT: $localize`:@@api.error.VERSION_CONFLICT:Someone else changed this at the same time. Reload and try again.`,
  SUBTREE_CHANGED: $localize`:@@api.error.SUBTREE_CHANGED:This branch changed while you were editing it. Reload and try again.`,
  UNDO_CONFLICT: $localize`:@@api.error.UNDO_CONFLICT:This change can no longer be undone because later edits depend on it.`,
  IDEMPOTENCY_MISMATCH: $localize`:@@api.error.IDEMPOTENCY_MISMATCH:This request was already sent with different content.`,
  LAST_OWNER: $localize`:@@api.error.LAST_OWNER:A workspace needs at least one owner. Make someone else an owner first.`,
  ALREADY_MEMBER: $localize`:@@api.error.ALREADY_MEMBER:This person is already a member of the workspace.`,
  INACTIVE_USER: $localize`:@@api.error.INACTIVE_USER:This account has been deactivated, so it cannot take on this role.`,
  NOT_FOUND: $localize`:@@api.error.NOT_FOUND:We could not find what you were looking for.`,
  NOTHING_TO_UNDO: $localize`:@@api.error.NOTHING_TO_UNDO:There is nothing to undo.`,
  NODE_DELETED: $localize`:@@api.error.NODE_DELETED:This node has been deleted.`,
  PARENT_DELETED: $localize`:@@api.error.PARENT_DELETED:The parent of this node has been deleted.`,
  CYCLE: $localize`:@@api.error.CYCLE:A node cannot be moved below itself.`,
  INVALID_ANCHOR: $localize`:@@api.error.INVALID_ANCHOR:The position you chose is no longer valid.`,
  ROOT_IMMUTABLE: $localize`:@@api.error.ROOT_IMMUTABLE:The root node cannot be moved or deleted.`,
  INVALID_PAYLOAD: $localize`:@@api.error.INVALID_PAYLOAD:Some of the values are not valid. Check the form and try again.`,
  LIMIT_EXCEEDED: $localize`:@@api.error.LIMIT_EXCEEDED:This would go over a limit of your plan.`,
  FORBIDDEN: $localize`:@@api.error.FORBIDDEN:You do not have permission to do this.`,
  MAP_ARCHIVED: $localize`:@@api.error.MAP_ARCHIVED:This map is archived and cannot be changed.`,
  RATE_LIMITED: $localize`:@@api.error.RATE_LIMITED:Too many attempts. Wait a moment and try again.`,
  STALE_MAP: $localize`:@@api.error.STALE_MAP:This map is out of date. Reload it to continue.`,
  MALFORMED_REQUEST: $localize`:@@api.error.MALFORMED_REQUEST:The request could not be read.`,
  NOT_AUTHENTICATED: $localize`:@@api.error.NOT_AUTHENTICATED:Please sign in to continue.`,
  AUTHENTICATION_FAILED: $localize`:@@api.error.AUTHENTICATION_FAILED:Your session has ended. Please sign in again.`,
  INVALID_CREDENTIALS: $localize`:@@api.error.INVALID_CREDENTIALS:The email address or password is not correct.`,
  INVALID_TOKEN: $localize`:@@api.error.INVALID_TOKEN:This link is invalid or has expired.`,
  CSRF_FAILED: $localize`:@@api.error.CSRF_FAILED:Your session could not be confirmed. Reload the page and sign in again.`,
  EMAIL_NOT_VERIFIED: $localize`:@@api.error.EMAIL_NOT_VERIFIED:Confirm your email address first.`,
  METHOD_NOT_ALLOWED: $localize`:@@api.error.METHOD_NOT_ALLOWED:This action is not supported.`,
  NOT_ACCEPTABLE: $localize`:@@api.error.NOT_ACCEPTABLE:The server cannot answer in a format this app understands.`,
  UNSUPPORTED_MEDIA_TYPE: $localize`:@@api.error.UNSUPPORTED_MEDIA_TYPE:The server does not accept this kind of content.`,
  INTERNAL_ERROR: $localize`:@@api.error.INTERNAL_ERROR:Something went wrong on our side. Please try again.`,
  SERVICE_UNAVAILABLE: $localize`:@@api.error.SERVICE_UNAVAILABLE:Lattice is temporarily unavailable. Please try again shortly.`,
  NETWORK_ERROR: $localize`:@@api.error.NETWORK_ERROR:Lattice cannot be reached. Check your connection and try again.`,
  UNEXPECTED_RESPONSE: $localize`:@@api.error.UNEXPECTED_RESPONSE:The server sent an unexpected response.`,
  SESSION_CHANGED: $localize`:@@api.error.SESSION_CHANGED:Your session changed before this finished. Check the page and try again.`,
};

/** Every reason in the contract's `Reason` enum. */
export const API_REASONS: readonly Reason[] = Object.keys(REASON_MESSAGES).filter(
  (key): key is Reason => !CLIENT_REASONS.has(key),
);

const REASON_SET: ReadonlySet<string> = new Set(API_REASONS);

const RETRYABLE_REASONS: ReadonlySet<ApiErrorReason> = new Set<ApiErrorReason>([
  'SERVICE_UNAVAILABLE',
  'NETWORK_ERROR',
]);

export function isReason(value: unknown): value is Reason {
  return typeof value === 'string' && REASON_SET.has(value);
}

export interface ApiErrorInit {
  readonly status: number;
  readonly reason: ApiErrorReason;
  readonly title: string;
  readonly detail: string;
  readonly type?: string | null;
  readonly instance?: string | null;
  readonly fieldErrors?: Readonly<Record<string, readonly string[]>>;
  readonly retryAfterSeconds?: number | null;
}

/** A failed API call, mapped from an RFC 9457 Problem Details response. */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  readonly status: number;
  readonly reason: ApiErrorReason;
  readonly title: string;
  readonly detail: string;
  readonly type: string | null;
  readonly instance: string | null;
  /** Per-field messages from the server; nested fields use dotted paths. */
  readonly fieldErrors: Readonly<Record<string, readonly string[]>>;
  /** Seconds from the `Retry-After` header, when the server sent one. */
  readonly retryAfterSeconds: number | null;

  constructor(init: ApiErrorInit) {
    super(init.detail);
    this.status = init.status;
    this.reason = init.reason;
    this.title = init.title;
    this.detail = init.detail;
    this.type = init.type ?? null;
    this.instance = init.instance ?? null;
    this.fieldErrors = init.fieldErrors ?? {};
    this.retryAfterSeconds = init.retryAfterSeconds ?? null;
  }

  /** True when the same request may succeed if it is sent again later. */
  get retryable(): boolean {
    return RETRYABLE_REASONS.has(this.reason);
  }
}

/** Localized, user-facing message for a reason. */
export function apiErrorMessage(error: ApiError | ApiErrorReason): string {
  const reason = typeof error === 'string' ? error : error.reason;
  return REASON_MESSAGES[reason];
}

function readString(record: Readonly<Record<string, unknown>>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

function readFieldErrors(value: unknown): Readonly<Record<string, readonly string[]>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, readonly string[]> = {};
  for (const [field, messages] of Object.entries(value)) {
    if (Array.isArray(messages)) {
      result[field] = messages.filter((message): message is string => typeof message === 'string');
    }
  }
  return result;
}

function parseBody(body: unknown): unknown {
  if (typeof body !== 'string') {
    return body;
  }
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return null;
  }
}

function readRetryAfter(response: HttpErrorResponse): number | null {
  const header = response.headers.get('Retry-After');
  if (header === null || !/^\d+$/.test(header.trim())) {
    return null;
  }
  return Number(header.trim());
}

function fallbackReason(status: number): ApiErrorReason {
  if (status === 0) {
    return 'NETWORK_ERROR';
  }
  if (status === 503) {
    return 'SERVICE_UNAVAILABLE';
  }
  return 'UNEXPECTED_RESPONSE';
}

/** Maps any HTTP failure to an {@link ApiError}; an existing `ApiError` is returned unchanged. */
export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) {
    return error;
  }
  if (!(error instanceof HttpErrorResponse)) {
    return new ApiError({
      status: 0,
      reason: 'UNEXPECTED_RESPONSE',
      title: 'Unexpected error',
      detail: error instanceof Error ? error.message : 'Unexpected error.',
    });
  }
  const retryAfterSeconds = readRetryAfter(error);
  const body = parseBody(error.error);
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const record = body as Readonly<Record<string, unknown>>;
    const reason = record['reason'];
    if (isReason(reason)) {
      return new ApiError({
        status: error.status,
        reason,
        title: readString(record, 'title') ?? reason,
        detail: readString(record, 'detail') ?? '',
        type: readString(record, 'type'),
        instance: readString(record, 'instance'),
        fieldErrors: readFieldErrors(record['errors']),
        retryAfterSeconds,
      });
    }
  }
  const reason = fallbackReason(error.status);
  return new ApiError({
    status: error.status,
    reason,
    title: reason,
    detail: error.message,
    retryAfterSeconds,
  });
}

/** The error for an operation whose session ended or changed account while it was running. */
export function sessionChanged(): ApiError {
  return new ApiError({
    status: 0,
    reason: 'SESSION_CHANGED',
    title: 'Session changed',
    detail: 'The session changed while the request was in flight; its result was discarded.',
  });
}
