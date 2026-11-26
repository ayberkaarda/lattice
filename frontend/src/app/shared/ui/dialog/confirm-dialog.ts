import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { Component, inject } from '@angular/core';

import { Button } from '../button/button';
import { DialogFrame } from './dialog';
import { DialogActions } from './dialog-actions';

export interface ConfirmDialogData {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  /** `danger` styles the confirm button for destructive actions. */
  readonly tone?: 'default' | 'danger';
}

/** Two-choice question used by `DialogService.confirm`. Focus starts on the safe choice. */
@Component({
  selector: 'app-confirm-dialog',
  imports: [Button, DialogActions, DialogFrame],
  template: `
    <app-dialog [title]="data.title">
      <p class="message">{{ data.message }}</p>
      <div appDialogActions>
        <button appButton cdkFocusInitial (click)="ref.close(false)">{{ cancelLabel }}</button>
        <button appButton [variant]="confirmVariant" (click)="ref.close(true)">
          {{ confirmLabel }}
        </button>
      </div>
    </app-dialog>
  `,
  styles: `
    .message {
      color: var(--color-text-muted);
    }
  `,
})
export class ConfirmDialog {
  protected readonly data = inject<ConfirmDialogData>(DIALOG_DATA);
  protected readonly ref = inject<DialogRef<boolean>>(DialogRef);

  protected readonly confirmLabel =
    this.data.confirmLabel ?? $localize`:@@ui.confirm.confirm:Confirm`;
  protected readonly cancelLabel = this.data.cancelLabel ?? $localize`:@@ui.confirm.cancel:Cancel`;
  protected readonly confirmVariant = this.data.tone === 'danger' ? 'danger' : 'primary';
}
