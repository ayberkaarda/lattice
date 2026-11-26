import { Dialog, DialogConfig, type DialogRef } from '@angular/cdk/dialog';
import type { ComponentType } from '@angular/cdk/portal';
import { inject, Injectable } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { uniqueId } from '../../id';
import { ConfirmDialog, type ConfirmDialogData } from './confirm-dialog';
import { DIALOG_CONTEXT, type DialogContext } from './dialog-context';

export type DialogSize = 'sm' | 'md' | 'lg';

export interface DialogOptions<D> {
  readonly data?: D;
  readonly size?: DialogSize;
  /** Escape, backdrop click and the close button dismiss the dialog. Defaults to true. */
  readonly dismissible?: boolean;
}

const WIDTHS: Readonly<Record<DialogSize, string>> = {
  sm: '25rem',
  md: '33rem',
  lg: '44rem',
};

/**
 * Opens modal dialogs on top of the CDK dialog: focus is trapped inside, moved to the first
 * tabbable element (or the one marked `cdkFocusInitial`) and restored to the opener on close.
 * The opened component should render its content inside `<app-dialog>`.
 */
@Injectable({ providedIn: 'root' })
export class DialogService {
  private readonly dialog = inject(Dialog);

  open<R = unknown, D = unknown, C = unknown>(
    component: ComponentType<C>,
    options: DialogOptions<D> = {},
  ): DialogRef<R, C> {
    const size = options.size ?? 'md';
    const context: DialogContext = {
      titleId: uniqueId('lt-dialog-title'),
      dismissible: options.dismissible ?? true,
    };
    const config = Object.assign(new DialogConfig<D, DialogRef<R, C>>(), {
      data: options.data ?? null,
      ariaModal: true,
      ariaLabelledBy: context.titleId,
      autoFocus: 'first-tabbable',
      restoreFocus: true,
      disableClose: !context.dismissible,
      hasBackdrop: true,
      backdropClass: 'lt-dialog-backdrop',
      panelClass: ['lt-dialog-pane', `lt-dialog-pane--${size}`],
      width: WIDTHS[size],
      maxWidth: 'calc(100vw - 2rem)',
      providers: [{ provide: DIALOG_CONTEXT, useValue: context }],
    });
    return this.dialog.open<R, D, C>(component, config);
  }

  /** Asks a yes/no question; resolves true only when the confirm button was chosen. */
  async confirm(data: ConfirmDialogData): Promise<boolean> {
    const ref = this.open<boolean, ConfirmDialogData, ConfirmDialog>(ConfirmDialog, {
      data,
      size: 'sm',
    });
    const result = await firstValueFrom(ref.closed);
    return result === true;
  }
}
