import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { Component, computed, inject, signal } from '@angular/core';

import { Button, DIALOG_IMPORTS, FORM_FIELD_IMPORTS } from '../../../../shared/ui';

export interface DeleteWorkspaceDialogData {
  readonly name: string;
}

/**
 * Asks the owner to type the workspace name before deleting it. The delete button stays
 * disabled until the name matches; the dialog closes with true only through that button.
 * Focus starts in the text box.
 */
@Component({
  selector: 'app-delete-workspace-dialog',
  imports: [Button, ...DIALOG_IMPORTS, ...FORM_FIELD_IMPORTS],
  templateUrl: './delete-workspace-dialog.html',
  styles: `
    .copy {
      display: grid;
      gap: var(--space-2);
      color: var(--color-text-muted);
    }

    .name {
      color: var(--color-text);
      font-weight: var(--weight-semibold);
      overflow-wrap: anywhere;
    }
  `,
})
export class DeleteWorkspaceDialog {
  protected readonly data = inject<DeleteWorkspaceDialogData>(DIALOG_DATA);
  protected readonly ref = inject<DialogRef<boolean>>(DialogRef);

  protected readonly title = $localize`:@@workspaces.delete.dialog.title:Delete ${this.data.name}:name:?`;
  protected readonly typed = signal('');

  protected readonly matches = computed(() => this.typed().trim() === this.data.name.trim());

  protected onInput(event: Event): void {
    this.typed.set((event.target as HTMLInputElement).value);
  }

  protected confirm(event: Event): void {
    event.preventDefault();
    if (this.matches()) {
      this.ref.close(true);
    }
  }
}
