import { InjectionToken } from '@angular/core';

/** Ids and options the dialog service hands to the `app-dialog` layout it opens. */
export interface DialogContext {
  /** Id the container's aria-labelledby points at; the dialog title must carry it. */
  readonly titleId: string;
  /** Whether Escape, the backdrop and the close button may dismiss the dialog. */
  readonly dismissible: boolean;
}

export const DIALOG_CONTEXT = new InjectionToken<DialogContext>('DIALOG_CONTEXT');
