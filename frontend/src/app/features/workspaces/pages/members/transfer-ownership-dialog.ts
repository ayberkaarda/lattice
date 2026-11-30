import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { Component, computed, inject, signal } from '@angular/core';

import type { InvitationRole, Member, Role } from '../../../../core/http/api-schema';
import { uniqueId } from '../../../../shared/id';
import { Button, DIALOG_IMPORTS, Icon } from '../../../../shared/ui';
import type { TransferOutcome } from '../../data/members.store';
import { errorMessage, isSuperseded } from '../../errors';
import { INVITATION_ROLES, ROLE_LABELS, ROLE_SUMMARIES } from '../../roles';

export interface TransferOwnershipDialogData {
  /** The member who becomes an owner. */
  readonly member: Member;
  readonly workspaceName: string;
  /** Sends the transfer with the role the caller keeps. */
  readonly transfer: (ownRole: InvitationRole) => Promise<TransferOutcome>;
}

const OUTCOMES: Readonly<Record<InvitationRole, string>> = {
  editor: $localize`:@@workspaces.transfer.outcome.editor:You become an editor and can no longer manage members or settings.`,
  viewer: $localize`:@@workspaces.transfer.outcome.viewer:You become a viewer and can no longer edit maps, manage members or change settings.`,
};

const BUSY = $localize`:@@workspaces.transfer.busy.error:Another change to one of you is still being saved. Try again when it has finished.`;

/**
 * Hands ownership of the workspace to another member in one step. The caller picks the role
 * they keep (editor by default, or viewer); leaving stays a separate action. Focus starts on
 * the chosen role, never on the confirm button; the consequence is the dialog's description.
 * The request runs from the dialog, so errors stay in it; while it runs the dialog cannot be
 * closed. Closes with the role the server gave the caller, or with nothing when cancelled.
 */
@Component({
  selector: 'app-transfer-ownership-dialog',
  imports: [Button, ...DIALOG_IMPORTS, Icon],
  templateUrl: './transfer-ownership-dialog.html',
  styleUrl: './transfer-ownership-dialog.css',
})
export class TransferOwnershipDialog {
  protected readonly data = inject<TransferOwnershipDialogData>(DIALOG_DATA);
  private readonly ref = inject<DialogRef<Role>>(DialogRef);

  protected readonly title = $localize`:@@workspaces.transfer.title:Transfer ownership to ${this.data.member.display_name}:name:?`;
  protected readonly idPrefix = uniqueId('lt-transfer');
  protected readonly options = INVITATION_ROLES.map((role) => ({
    role,
    label: ROLE_LABELS[role],
    summary: ROLE_SUMMARIES[role],
  }));

  protected readonly ownRole = signal<InvitationRole>('editor');
  protected readonly busy = signal(false);
  protected readonly errorText = signal<string | null>(null);

  protected readonly outcome = computed(() => OUTCOMES[this.ownRole()]);

  protected choose(role: InvitationRole): void {
    this.ownRole.set(role);
    this.errorText.set(null);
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
    this.busy.set(true);
    this.errorText.set(null);
    let outcome: TransferOutcome;
    try {
      outcome = await this.data.transfer(this.ownRole());
    } finally {
      this.busy.set(false);
    }
    if (outcome.status === 'done') {
      this.ref.close(outcome.previousOwner.role);
    } else if (outcome.status === 'busy') {
      this.errorText.set(BUSY);
    } else if (isSuperseded(outcome.error)) {
      // The account changed meanwhile; the page reloads, and nothing is reported here.
      this.ref.close();
    } else {
      this.errorText.set(errorMessage(outcome.error));
    }
  }
}
