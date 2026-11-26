import { DialogRef } from '@angular/cdk/dialog';
import { Component, inject, input } from '@angular/core';

import { uniqueId } from '../../id';
import { Button } from '../button/button';
import { Icon } from '../icon/icon';
import { DIALOG_CONTEXT } from './dialog-context';

/**
 * Visual frame of a dialog opened through `DialogService`: title, optional description,
 * body and an actions row. Put buttons in an element marked `appDialogActions`.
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
  imports: [Button, Icon],
  templateUrl: './dialog.html',
  styleUrl: './dialog.css',
})
export class DialogFrame {
  private readonly context = inject(DIALOG_CONTEXT, { optional: true });
  private readonly ref = inject(DialogRef, { optional: true });

  readonly title = input.required<string>();
  readonly description = input<string | null>(null);

  protected readonly titleId = this.context?.titleId ?? uniqueId('lt-dialog-title');
  protected readonly dismissible = (this.context?.dismissible ?? true) && this.ref !== null;

  protected close(): void {
    this.ref?.close();
  }
}
