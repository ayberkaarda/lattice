import type { FieldTree } from '@angular/forms/signals';

/**
 * The message to show under a field: its first error once the field was left or the form was
 * submitted, so people are not told off while they are still typing for the first time.
 */
export function visibleError(field: FieldTree<string>): string | null {
  const state = field();
  if (!state.touched()) {
    return null;
  }
  return state.errors()[0]?.message ?? null;
}

/** Moves focus to the first field (in the given order) that has an error. */
export function focusFirstInvalid(fields: readonly FieldTree<string>[]): void {
  fields
    .find((field) => field().invalid())?.()
    .focusBoundControl();
}
