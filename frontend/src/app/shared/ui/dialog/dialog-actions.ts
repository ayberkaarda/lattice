import { Directive } from '@angular/core';

/** Marks the row of dialog buttons projected into the bottom of `app-dialog`. */
@Directive({
  selector: '[appDialogActions]',
  host: { class: 'lt-dialog-actions' },
})
export class DialogActions {}
