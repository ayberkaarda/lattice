import { DestroyRef, Directive, ElementRef, afterNextRender, inject } from '@angular/core';

import { uniqueId } from '../../id';

/**
 * Marks the element that describes an open dialog: the dialog's `aria-describedby` points at
 * it while it is rendered, so screen readers read it after the title. Use it once per dialog,
 * for content richer than the `description` input of `app-dialog` (which uses it itself).
 *
 * ```html
 * <app-dialog title="Remove Grace?">
 *   <p appDialogDescription>Grace loses access <strong>right away</strong>.</p>
 * </app-dialog>
 * ```
 */
@Directive({
  selector: '[appDialogDescription]',
  host: { '[id]': 'id' },
})
export class DialogDescription {
  readonly id = uniqueId('lt-dialog-description');

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    let dialog: Element | null = null;
    // The dialog container is the element with the dialog role around the projected content.
    // It renders its own aria-describedby only from the dialog config, which stays empty.
    afterNextRender(() => {
      dialog = host.closest('[role="dialog"], [role="alertdialog"]');
      dialog?.setAttribute('aria-describedby', this.id);
    });
    inject(DestroyRef).onDestroy(() => {
      if (dialog?.getAttribute('aria-describedby') === this.id) {
        dialog.removeAttribute('aria-describedby');
      }
    });
  }
}
