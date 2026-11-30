import { DatePipe } from '@angular/common';
import {
  Component,
  type ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';

import type { ApiError } from '../../../../core/http/api-error';
import type { InvitationRole, Member, Role } from '../../../../core/http/api-schema';
import {
  Avatar,
  Button,
  DialogService,
  Icon,
  MENU_IMPORTS,
  ToastService,
} from '../../../../shared/ui';
import { MembersStore, type TransferOutcome } from '../../data/members.store';
import { WorkspaceStore } from '../../data/workspace.store';
import { errorMessage, isAccessChange, isSuperseded } from '../../errors';
import { ROLES, ROLE_LABELS, can, isRole } from '../../roles';
import { RoleBadge } from '../../ui/role-badge';
import { StatePanel } from '../../ui/state-panel';
import { workspaceLink } from '../../workspace-paths';
import {
  TransferOwnershipDialog,
  type TransferOwnershipDialogData,
} from './transfer-ownership-dialog';

const MAKE_ROLE_LABELS: Readonly<Record<Role, string>> = {
  owner: $localize`:@@workspaces.members.make.owner:Make owner`,
  editor: $localize`:@@workspaces.members.make.editor:Make editor`,
  viewer: $localize`:@@workspaces.members.make.viewer:Make viewer`,
};

/**
 * Members of the workspace. Owners change roles (shown at once, undone if the server refuses),
 * hand ownership to another member in one step and remove people; everyone can leave. The last owner cannot leave or step down, which the
 * page explains before the server has to.
 */
@Component({
  selector: 'app-members-page',
  imports: [Avatar, Button, DatePipe, Icon, ...MENU_IMPORTS, RoleBadge, RouterLink, StatePanel],
  providers: [MembersStore],
  templateUrl: './members-page.html',
  styleUrls: ['../../ui/page.css', './members-page.css'],
})
export class MembersPage {
  protected readonly workspace = inject(WorkspaceStore);
  protected readonly store = inject(MembersStore);
  private readonly dialogs = inject(DialogService);
  private readonly toasts = inject(ToastService);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);

  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');
  private readonly rows = viewChildren<ElementRef<HTMLElement>>('row');

  protected readonly roles = ROLES.map((role) => ({ role, label: MAKE_ROLE_LABELS[role] }));
  protected readonly canManage = computed(() => can(this.workspace.role(), 'manageMembers'));
  protected readonly invitationsLink = computed(() =>
    workspaceLink(this.workspace.slug() ?? '', 'invitations'),
  );
  protected readonly error = computed(() => {
    const error = this.store.error();
    return error === null ? '' : errorMessage(error);
  });
  protected readonly moreError = computed(() => {
    const error = this.store.moreError();
    return error === null ? '' : errorMessage(error);
  });

  constructor() {
    effect(() => {
      const slug = this.workspace.slug();
      if (slug !== null) {
        untracked(() => {
          void this.store.load(slug);
        });
      }
    });
  }

  protected isSelf(member: Member): boolean {
    return member.user_id === this.store.selfId();
  }

  protected actionsLabel(member: Member): string {
    return $localize`:@@workspaces.members.actions:Actions for ${member.display_name}:name:`;
  }

  /** A role item is unavailable when it is the current role, or when it would drop the last owner. */
  protected roleDisabled(member: Member, role: Role): boolean {
    if (member.role === role) {
      return true;
    }
    return this.isSelf(member) && this.store.isSoleOwner();
  }

  protected retry(): void {
    void this.store.reload();
  }

  /**
   * Loads the next page and keeps keyboard users in the list: focus moves to the first new row,
   * or to the heading when the button disappears without new rows.
   */
  protected async loadMore(): Promise<void> {
    const before = this.store.items().length;
    await this.store.loadMore();
    if (this.store.moreError() !== null) {
      return;
    }
    const added = this.store.items().length > before;
    this.focusAfterRender(() => (added ? this.rows()[before] : this.heading()));
  }

  protected onAction(member: Member, value: string): void {
    if (value === 'remove') {
      void this.remove(member);
    } else if (value === 'transfer') {
      void this.transferOwnership(member);
    } else if (value === 'leave') {
      void this.leave();
    } else if (value.startsWith('role:')) {
      const role = value.slice('role:'.length);
      if (isRole(role)) {
        void this.changeRole(member, role);
      }
    }
  }

  protected async changeRole(member: Member, role: Role): Promise<void> {
    // The workspace is fixed before asking, so the answer applies to the one the dialog named.
    const slug = this.store.slug();
    if (slug === null || !(await this.confirmRoleChange(member, role))) {
      return;
    }
    const error = await this.store.changeRole(slug, member.user_id, role);
    if (error !== null) {
      this.fail(error);
      return;
    }
    if (this.isSelf(member) && this.workspace.slug() === slug) {
      this.workspace.setOwnRole(role);
    }
    this.toasts.show({
      tone: 'success',
      message: this.isSelf(member)
        ? $localize`:@@workspaces.members.role.selfDone:You are now ${ROLE_LABELS[role]}:role: in this workspace.`
        : $localize`:@@workspaces.members.role.done:${member.display_name}:name: is now ${ROLE_LABELS[role]}:role:.`,
    });
  }

  /**
   * Opens the transfer dialog, which sends the request and shows its errors. On success the
   * caller's own role changes at once, so owner-only controls disappear without a reload, and
   * focus moves to the heading because the row menu that opened the dialog is gone.
   */
  protected async transferOwnership(member: Member): Promise<void> {
    // The workspace is fixed before asking, so the answer applies to the one the dialog named.
    const slug = this.store.slug();
    if (slug === null) {
      return;
    }
    const ref = this.dialogs.open<Role, TransferOwnershipDialogData, TransferOwnershipDialog>(
      TransferOwnershipDialog,
      {
        data: {
          member,
          workspaceName: this.workspace.workspace()?.name ?? '',
          transfer: (ownRole) => this.sendTransfer(slug, member, ownRole),
        },
        size: 'sm',
      },
    );
    if ((await firstValueFrom(ref.closed)) !== undefined) {
      this.focusAfterRender(() => this.heading());
    }
  }

  protected async remove(member: Member): Promise<void> {
    const slug = this.store.slug();
    const name = this.workspace.workspace()?.name ?? '';
    if (slug === null) {
      return;
    }
    const confirmed = await this.dialogs.confirm({
      title: $localize`:@@workspaces.members.remove.title:Remove ${member.display_name}:name:?`,
      message: $localize`:@@workspaces.members.remove.message:${member.display_name}:name: loses access to ${name}:workspace: right away. You can invite them again later.`,
      confirmLabel: $localize`:@@workspaces.members.remove.confirm:Remove member`,
      tone: 'danger',
    });
    if (!confirmed) {
      return;
    }
    const error = await this.store.remove(slug, member.user_id);
    if (error !== null) {
      this.fail(error);
      return;
    }
    this.toasts.show({
      tone: 'success',
      message: $localize`:@@workspaces.members.remove.done:${member.display_name}:name: was removed from the workspace.`,
    });
    this.focusAfterRender(() => this.heading());
  }

  protected async leave(): Promise<void> {
    const slug = this.store.slug();
    const name = this.workspace.workspace()?.name ?? '';
    if (slug === null) {
      return;
    }
    const confirmed = await this.dialogs.confirm({
      title: $localize`:@@workspaces.members.leave.title:Leave ${name}:workspace:?`,
      message: $localize`:@@workspaces.members.leave.message:You lose access to this workspace right away. To come back, an owner has to invite you again.`,
      confirmLabel: $localize`:@@workspaces.members.leave.confirm:Leave workspace`,
      tone: 'danger',
    });
    if (!confirmed) {
      return;
    }
    const error = await this.store.leave(slug);
    if (error !== null) {
      this.fail(error);
      return;
    }
    this.toasts.show({
      tone: 'success',
      message: $localize`:@@workspaces.members.leave.done:You left ${name}:workspace:.`,
    });
    if (this.workspace.slug() === slug) {
      await this.router.navigate(workspaceLink());
    }
  }

  private confirmRoleChange(member: Member, role: Role): Promise<boolean> {
    if (this.isSelf(member) && member.role === 'owner') {
      return this.dialogs.confirm({
        title: $localize`:@@workspaces.members.stepDown.title:Step down as owner?`,
        message: $localize`:@@workspaces.members.stepDown.message:You become ${ROLE_LABELS[role]}:role: and can no longer manage members or settings. Another owner can make you an owner again.`,
        confirmLabel: $localize`:@@workspaces.members.stepDown.confirm:Step down`,
        tone: 'danger',
      });
    }
    if (role === 'owner') {
      return this.dialogs.confirm({
        title: $localize`:@@workspaces.members.promote.title:Make ${member.display_name}:name: an owner?`,
        message: $localize`:@@workspaces.members.promote.message:Owners can rename or delete the workspace and change everyone's role, including yours.`,
        confirmLabel: $localize`:@@workspaces.members.promote.confirm:Make owner`,
      });
    }
    return Promise.resolve(true);
  }

  /**
   * Sends a transfer for the dialog, which shows every outcome but success itself. The own role
   * and the confirmation follow only a transfer the server confirmed, with the role it
   * returned (also when the dialog was closed meanwhile). A failure reloads what it may have
   * made stale.
   */
  private async sendTransfer(
    slug: string,
    member: Member,
    ownRole: InvitationRole,
  ): Promise<TransferOutcome> {
    const outcome = await this.store.transferOwnership(slug, member.user_id, ownRole);
    if (outcome.status === 'done') {
      const role = outcome.previousOwner.role;
      if (this.workspace.slug() === slug) {
        this.workspace.setOwnRole(role);
      }
      this.toasts.show({
        tone: 'success',
        message: $localize`:@@workspaces.transfer.done:${member.display_name}:name: is now an owner. You are now ${ROLE_LABELS[role]}:role:.`,
      });
    } else if (outcome.status === 'failed' && isSuperseded(outcome.error)) {
      void this.workspace.refresh();
    } else if (outcome.status === 'failed' && isAccessChange(outcome.error)) {
      void this.workspace.refresh();
      void this.store.reload();
    }
    return outcome;
  }

  /** Shows the failure; reloads what it may have made stale (roles, membership, owner count). */
  private fail(error: ApiError): void {
    if (isSuperseded(error)) {
      // The account changed meanwhile; the store reads the list again, nothing is reported.
      void this.workspace.refresh();
      return;
    }
    this.toasts.show({ tone: 'error', message: errorMessage(error) });
    if (isAccessChange(error)) {
      void this.workspace.refresh();
    }
    if (isAccessChange(error) || error.reason === 'LAST_OWNER') {
      void this.store.reload();
    }
  }

  private focusAfterRender(target: () => ElementRef<HTMLElement> | undefined): void {
    afterNextRender(
      () => {
        target()?.nativeElement.focus();
      },
      { injector: this.injector },
    );
  }
}
