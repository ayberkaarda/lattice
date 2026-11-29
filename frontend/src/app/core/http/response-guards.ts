import { type OperatorFunction, map } from 'rxjs';

import { ApiError } from './api-error';
import type {
  AccessToken,
  Detail,
  Invitation,
  InvitationRole,
  IssuedTicket,
  LoginResponse,
  MapSnapshot,
  MapSummary,
  Member,
  NodeViewState,
  OperationPage,
  Role,
  Schemas,
  User,
  ViewState,
  Workspace,
} from './api-schema';
import type { KeysetPage } from './keyset';
import type { CanonicalOperation } from '../ws/generated/messages';
import {
  validateCanonicalOperation,
  validateLinkState,
  validateNodeState,
  validateSettings,
} from '../ws/generated/validators';

/**
 * Runtime shape checks for API responses. Every JSON body a client returns is checked here
 * before the app sees it, so a malformed response becomes an `ApiError` instead of a crash.
 * Each guard lists every property of its generated type (`Shape<T>` makes a missing key a
 * compile error), which keeps the checks in step with `api.types.ts`.
 */
export type Guard<T> = (value: unknown) => value is T;

type Check = (value: unknown) => boolean;

/** One check per property of `T`, optional properties included. */
type Shape<T> = { readonly [K in keyof T]-?: Check };

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objectOf<T>(shape: Shape<T>): Guard<T> {
  const entries = Object.entries<Check>(shape);
  return (value: unknown): value is T =>
    isRecord(value) && entries.every(([key, check]) => check(value[key]));
}

const isString: Check = (value) => typeof value === 'string';
const isNonEmptyString: Check = (value) => typeof value === 'string' && value !== '';
const isBoolean: Check = (value) => typeof value === 'boolean';
const nullable =
  (check: Check): Check =>
  (value) =>
    value === null || check(value);
const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);
const oneOf = <V extends string>(allowed: Readonly<Record<V, true>>): Check => {
  const values: ReadonlySet<string> = new Set(Object.keys(allowed));
  return (value) => typeof value === 'string' && values.has(value);
};

/** Avatar images are rendered as URLs, so only `https:` is accepted (no `javascript:`/`data:`). */
const isHttpsUrl: Check = (value) => {
  if (typeof value !== 'string') {
    return false;
  }
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

const ROLES: Readonly<Record<Role, true>> = { owner: true, editor: true, viewer: true };
const INVITATION_ROLES: Readonly<Record<InvitationRole, true>> = { editor: true, viewer: true };
const PLANS: Readonly<Record<Schemas['PlanEnum'], true>> = { free: true, team: true };

export const isUser: Guard<User> = objectOf<User>({
  id: isNonEmptyString,
  email: isString,
  display_name: isString,
  is_email_verified: isBoolean,
  created_at: isString,
  avatar_url: optional(nullable(isHttpsUrl)),
  preferences: optional(isRecord),
});

export const isAccessToken: Guard<AccessToken> = objectOf<AccessToken>({
  access: isNonEmptyString,
  access_expires_at: isString,
});

export const isLoginResponse: Guard<LoginResponse> = objectOf<LoginResponse>({
  access: isNonEmptyString,
  access_expires_at: isString,
  user: isUser,
});

export const isDetail: Guard<Detail> = objectOf<Detail>({ detail: isString });

export const isWorkspace: Guard<Workspace> = objectOf<Workspace>({
  id: isNonEmptyString,
  slug: isNonEmptyString,
  name: isString,
  plan: oneOf(PLANS),
  role: oneOf(ROLES),
  created_at: isString,
  created_by: isString,
});

export const isMember: Guard<Member> = objectOf<Member>({
  user_id: isNonEmptyString,
  email: isString,
  display_name: isString,
  avatar_url: nullable(isHttpsUrl),
  invited_by: nullable(isString),
  joined_at: isString,
  role: oneOf(ROLES),
});

export const isInvitation: Guard<Invitation> = objectOf<Invitation>({
  id: isNonEmptyString,
  email: isString,
  role: oneOf(INVITATION_ROLES),
  invited_by: isString,
  created_at: isString,
  expires_at: isString,
});

function pageOf<T>(item: Guard<T>): Guard<KeysetPage<T>> {
  return objectOf<KeysetPage<T>>({
    next: nullable(isString),
    previous: nullable(isString),
    results: (value) => Array.isArray(value) && value.every(item),
  });
}

export const isWorkspacePage: Guard<KeysetPage<Workspace>> = pageOf(isWorkspace);
export const isMemberPage: Guard<KeysetPage<Member>> = pageOf(isMember);
export const isInvitationPage: Guard<KeysetPage<Invitation>> = pageOf(isInvitation);

/** The error raised for a response body that does not match its contract type. */
export function invalidResponse(what: string): ApiError {
  return new ApiError({
    status: 0,
    reason: 'UNEXPECTED_RESPONSE',
    title: 'Invalid response',
    detail: `The server returned an invalid ${what} response.`,
  });
}

/** Asserts a value against `guard`; for httpResource's `parse` option. */
export function parseWith<T>(guard: Guard<T>, what: string): (value: unknown) => T {
  return (value) => {
    if (!guard(value)) {
      throw invalidResponse(what);
    }
    return value;
  };
}

/** Operator that lets only bodies matching `guard` through and fails with an `ApiError` otherwise. */
export function validated<T>(guard: Guard<T>, what: string): OperatorFunction<unknown, T> {
  return map(parseWith(guard, what));
}

const isCount: Check = (value) => Number.isSafeInteger(value) && (value as number) >= 0;
const arrayOf =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check);

export const isMapSummary: Guard<MapSummary> = objectOf<MapSummary>({
  id: isNonEmptyString,
  workspace: isNonEmptyString,
  title: isString,
  settings: isRecord,
  version: isCount,
  node_count: isCount,
  link_count: isCount,
  archived_at: nullable(isString),
  created_at: isString,
  created_by: isString,
  updated_at: isString,
});

export const isMapSummaryPage: Guard<KeysetPage<MapSummary>> = pageOf(isMapSummary);

/** Nodes, links and settings are checked with the generated contract validators. */
export const isMapSnapshot: Guard<MapSnapshot> = objectOf<MapSnapshot>({
  map_id: isNonEmptyString,
  version: isCount,
  settings: (value) => validateSettings(value),
  nodes: arrayOf((value) => validateNodeState(value)),
  links: arrayOf((value) => validateLinkState(value)),
});

export const isCanonicalOperation: Guard<CanonicalOperation> = (
  value: unknown,
): value is CanonicalOperation => validateCanonicalOperation(value);

export const isOperationPage: Guard<OperationPage> = objectOf<OperationPage>({
  next: nullable(isString),
  results: arrayOf(isCanonicalOperation),
});

export const isViewState: Guard<ViewState> = objectOf<ViewState>({
  collapsed: arrayOf(isNonEmptyString),
});

export const isNodeViewState: Guard<NodeViewState> = objectOf<NodeViewState>({
  node_id: isNonEmptyString,
  collapsed: isBoolean,
});

/** Tickets are 43-character unpadded base64url strings; anything else is never put in a URL. */
const TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const isIssuedTicket: Guard<IssuedTicket> = objectOf<IssuedTicket>({
  ticket: (value) => typeof value === 'string' && TICKET_PATTERN.test(value),
  expires_in: isCount,
});
