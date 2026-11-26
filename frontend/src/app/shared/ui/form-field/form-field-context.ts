import { InjectionToken, type Signal } from '@angular/core';

/** What a form field shares with the control projected into it. */
export interface FormFieldContext {
  /** Space-separated ids of the hint and the current error, or null. */
  readonly describedBy: Signal<string | null>;
  readonly invalid: Signal<boolean>;
}

export const FORM_FIELD = new InjectionToken<FormFieldContext>('FORM_FIELD');
