import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { Component, computed, inject, signal } from '@angular/core';

import type { ApiError } from '../../../../core/http/api-error';
import type { InvitationRole, Member } from '../../../../core/http/api-schema';
import { uniqueId } from '../../../../shared/id';
import { Button, DIALOG_IMPORTS, Icon } from '../../../../shared/ui';
import { errorMessage, isSuperseded } from '../../errors';
import { INVITATION_ROLES, ROLE_LABELS, ROLE_SUMMARIES } from '../../roles';

export interface TransferOwnershipDialogData {
  /** The member who becomes an owner. */
  readonly member: Member;
  readonly workspaceName: string;
  /** Sends the transfer with the caller's new role; resolves to the error, or null on success. */
  readonly transfer: (ownRole: InvitationRole) => Promise<ApiError | null>;
}

const OUTCOMES: Readonly<Record<InvitationRole, string>> = {
  editor: $localize`:@@workspaces.transfer.outcome.editor:You become an editor and can no longer manage members or settings.`,
  viewer: $localize`:@@workspaces.transfer.outcome.viewer:You become a viewer and can no longer edit maps, manage members or change settings.`,
};

/**
 * Hands ownership of the workspace to another member in one step. The caller picks the role
 * they keep (editor by default, or viewer); leaving stays a separate action. Focus starts on
 * the chosen role, never on the confirm button. The request runs from the dialog, so errors
 * stay in it; while it runs, Escape and Cancel are blocked. Closes with the role the caller
 * now has, or with nothing when cancelled.
 */
@Component({
  selector: 'app-transfer-ownership-dialog',
  imports: [Button, ...DIALOG_IMPORTS, Icon],
  templateUrl: './transfer-ownership-dialog.html',
  styleUrl: './transfer-ownership-dialog.css',
})
export class TransferOwnershipDialog {
  protected readonly data = inject<TransferOwnershipDialogData>(DIALOG_DATA);
  private readonly ref = inject<DialogRef<InvitationRole>>(DialogRef);

  protected readonly title = $localize`:@@workspaces.transfer.title:Transfer ownership to ${this.data.member.display_name}:name:?`;
  protected readonly idPrefix = uniqueId('lt-transfer');
  protected readonly options = INVITATION_ROLES.map((role) => ({
    role,
    label: ROLE_LABELS[role],
    summary: ROLE_SUMMARIES[role],
  }));

  protected readonly ownRole = signal<InvitationRole>('editor');
  protected readonly busy = signal(false);
  private readonly error = signal<ApiError | null>(null);

  protected readonly outcome = computed(() => OUTCOMES[this.ownRole()]);
  protected readonly errorText = computed(() => {
    const error = this.error();
    return error === null ? null : errorMessage(error);
  });

  protected choose(role: InvitationRole): void {
    this.ownRole.set(role);
    this.error.set(null);
  }

  protected cancel(): void {
    if (!this.busy()) {
      this.ref.close();
    }
  }

  protected async confirm(): Promise<void> {
    if (this.busy()) {
      return;
    }
    const role = this.ownRole();
    const disableClose = this.ref.disableClose;
    this.busy.set(true);
    this.ref.disableClose = true;
    this.error.set(null);
    let error: ApiError | null;
    try {
      error = await this.data.transfer(role);
    } finally {
      this.busy.set(false);
      this.ref.disableClose = disableClose;
    }
    if (error === null) {
      this.ref.close(role);
    } else if (isSuperseded(error)) {
      // The account changed meanwhile; the page reloads, and nothing is reported here.
      this.ref.close();
    } else {
      this.error.set(error);
    }
  }
}
