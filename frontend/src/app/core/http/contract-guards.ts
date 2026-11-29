import type { MapSnapshot, OperationPage } from './api-schema';
import {
  type Guard,
  arrayOf,
  isCount,
  isNonEmptyString,
  isString,
  nullable,
  objectOf,
} from './response-guards';
import type { CanonicalOperation } from '../ws/generated/messages';
import {
  validateCanonicalOperation,
  validateLinkState,
  validateNodeState,
  validateSettings,
} from '../ws/generated/validators';

/**
 * Response guards built on the generated contract validators. The validator module is
 * several hundred kilobytes, so only the lazily loaded map features import this file; the
 * guards of `response-guards.ts` are part of the initial bundle.
 */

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
