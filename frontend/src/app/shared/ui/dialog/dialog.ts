import { DialogRef } from '@angular/cdk/dialog';
import { Component, booleanAttribute, effect, inject, input } from '@angular/core';

import { uniqueId } from '../../id';
import { Button } from '../button/button';
import { Icon } from '../icon/icon';
import { DIALOG_CONTEXT } from './dialog-context';
import { DialogDescription } from './dialog-description';

/**
 * Visual frame of a dialog opened through `DialogService`: title, optional description,
 * body and an actions row. Put buttons in an element marked `appDialogActions`. The
 * `description` (or one element marked `appDialogDescription`) is the dialog's accessible
 * description. While `busy` is true (work the dialog started is still running) it cannot be
 * dismissed: the close button is disabled, and Escape and the backdrop do nothing.
 *
 * ```html
 * <app-dialog title="Rename map">
 *   <app-form-field label="Name"><input appInput /></app-form-field>
 *   <div appDialogActions>
 *     <button appButton (click)="ref.close()">Cancel</button>
 *     <button appButton [variant]="'primary'" type="submit">Save</button>
 *   </div>
 * </app-dialog>
 * ```
 */
@Component({
  selector: 'app-dialog',
  imports: [Button, DialogDescription, Icon],
  templateUrl: './dialog.html',
  styleUrl: './dialog.css',
})
export class DialogFrame {
  private readonly context = inject(DIALOG_CONTEXT, { optional: true });
  private readonly ref = inject(DialogRef, { optional: true });

  readonly title = input.required<string>();
  readonly description = input<string | null>(null);
  readonly busy = input(false, { transform: booleanAttribute });

  protected readonly titleId = this.context?.titleId ?? uniqueId('lt-dialog-title');
  protected readonly dismissible = (this.context?.dismissible ?? true) && this.ref !== null;

  constructor() {
    const ref = this.ref;
    if (ref !== null) {
      // Escape and the backdrop follow the ref's flag; it keeps what the dialog was opened with.
      const closable = !ref.disableClose;
      effect(() => {
        ref.disableClose = !closable || this.busy();
      });
    }
  }

  protected close(): void {
    if (!this.busy()) {
      this.ref?.close();
    }
  }
}
