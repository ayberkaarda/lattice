import {
  Component,
  type ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';

import { ApiError } from '../../../../core/http/api-error';
import type { Invitation, InvitationRole } from '../../../../core/http/api-schema';
import {
  Button,
  DialogService,
  FORM_FIELD_IMPORTS,
  Icon,
  ToastService,
} from '../../../../shared/ui';
import { InvitationsStore } from '../../data/invitations.store';
import { WorkspaceStore } from '../../data/workspace.store';
import { errorMessage, hasFieldError, isAccessChange, isSuperseded } from '../../errors';
import { INVITATION_ROLES, ROLE_LABELS, ROLE_SUMMARIES, can, isInvitationRole } from '../../roles';
import { RelativeTimePipe } from '../../ui/relative-time.pipe';
import { RoleBadge } from '../../ui/role-badge';
import { StatePanel } from '../../ui/state-panel';

/** Longest address the server accepts. */
const EMAIL_MAX_LENGTH = 254;

/** A deliberately loose shape check; the server has the final word. */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

/** Expiring within this window is highlighted. */
const SOON = 24 * 60 * 60 * 1000;

function emailProblem(value: string): string | null {
  const email = value.trim();
  if (email === '') {
    return $localize`:@@workspaces.invitations.email.required:Enter the email address to invite.`;
  }
  if (email.length > EMAIL_MAX_LENGTH || !EMAIL_SHAPE.test(email)) {
    return $localize`:@@workspaces.invitations.email.invalid:Enter a valid email address, like name@example.com.`;
  }
  return null;
}

/**
 * Inviting people by email and the list of pending invitations (owners only). The confirmation
 * reads the same whether or not the address has an account, so the page reveals nothing the
 * server does not.
 */
@Component({
  selector: 'app-invitations-page',
  imports: [Button, ...FORM_FIELD_IMPORTS, Icon, RelativeTimePipe, RoleBadge, StatePanel],
  providers: [InvitationsStore],
  templateUrl: './invitations-page.html',
  styleUrls: ['../../ui/page.css', './invitations-page.css'],
})
export class InvitationsPage {
  protected readonly workspace = inject(WorkspaceStore);
  protected readonly store = inject(InvitationsStore);
  private readonly dialogs = inject(DialogService);
  private readonly toasts = inject(ToastService);
  private readonly injector = inject(Injector);

  private readonly emailInput = viewChild<ElementRef<HTMLInputElement>>('emailInput');
  private readonly listHeading = viewChild<ElementRef<HTMLElement>>('listHeading');
  private readonly rows = viewChildren<ElementRef<HTMLElement>>('row');
  private readonly banner = viewChild<ElementRef<HTMLElement>>('banner');

  protected readonly roles = INVITATION_ROLES.map((role) => ({ role, label: ROLE_LABELS[role] }));
  protected readonly canManage = computed(() => can(this.workspace.role(), 'manageMembers'));

  protected readonly email = signal('');
  protected readonly role = signal<InvitationRole>('editor');
  private readonly submitted = signal(false);
  private readonly sendError = signal<ApiError | null>(null);
  /** Confirmation of the last invitation sent; worded the same whether or not the address has an account. */
  protected readonly sentTo = signal<string | null>(null);

  protected readonly roleHint = computed(() => ROLE_SUMMARIES[this.role()]);
  protected readonly emailError = computed(() => {
    const error = this.sendError();
    if (error?.reason === 'ALREADY_MEMBER') {
      return errorMessage(error);
    }
    if (hasFieldError(error, 'email')) {
      return $localize`:@@workspaces.invitations.email.rejected:This address cannot be invited. Check it and try again.`;
    }
    return this.submitted() ? emailProblem(this.email()) : null;
  });
  protected readonly formError = computed(() => {
    const error = this.sendError();
    if (error === null || error.reason === 'ALREADY_MEMBER' || hasFieldError(error, 'email')) {
      return null;
    }
    return errorMessage(error);
  });
  protected readonly listError = computed(() => {
    const error = this.store.error();
    return error === null ? '' : errorMessage(error);
  });
  protected readonly moreError = computed(() => {
    const error = this.store.moreError();
    return error === null ? '' : errorMessage(error);
  });
  /** One timestamp per render, so every row is measured against the same moment. */
  protected readonly now = computed(() => {
    this.store.items();
    return Date.now();
  });

  constructor() {
    effect(() => {
      const slug = this.workspace.slug();
      const allowed = this.canManage();
      if (slug !== null && allowed) {
        untracked(() => {
          void this.store.load(slug);
        });
      }
    });
  }

  protected onEmail(event: Event): void {
    this.email.set((event.target as HTMLInputElement).value);
    this.sentTo.set(null);
    if (this.sendError() !== null) {
      this.sendError.set(null);
    }
  }

  protected onRole(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    if (isInvitationRole(value)) {
      this.role.set(value);
    }
  }

  protected expiresSoon(invitation: Invitation): boolean {
    return Date.parse(invitation.expires_at) - this.now() < SOON;
  }

  protected revokeLabel(invitation: Invitation): string {
    return $localize`:@@workspaces.invitations.revoke.label:Revoke the invitation for ${invitation.email}:email:`;
  }

  protected retry(): void {
    const slug = this.workspace.slug();
    if (slug !== null) {
      void this.store.load(slug);
    }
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
    this.focusAfterRender(() => (added ? this.rows()[before] : this.listHeading()));
  }

  protected async send(event: Event): Promise<void> {
    event.preventDefault();
    this.submitted.set(true);
    this.sentTo.set(null);
    this.sendError.set(null);
    if (emailProblem(this.email()) !== null) {
      this.emailInput()?.nativeElement.focus();
      return;
    }
    const slug = this.store.slug();
    if (slug === null) {
      return;
    }
    const email = this.email().trim();
    const result = await this.store.send(slug, { email, role: this.role() });
    if (this.store.slug() !== slug) {
      // Another workspace opened meanwhile; this form now belongs to it.
      return;
    }
    if (result instanceof ApiError && isSuperseded(result)) {
      // The account changed meanwhile: nothing to report, read the workspace again.
      void this.workspace.refresh();
      return;
    }
    if (result instanceof ApiError) {
      this.sendError.set(result);
      if (isAccessChange(result)) {
        void this.workspace.refresh();
      }
      this.focusAfterRender(() => (this.emailError() === null ? this.banner() : this.emailInput()));
      return;
    }
    this.submitted.set(false);
    this.email.set('');
    this.sentTo.set(result.email);
    this.focusAfterRender(() => this.emailInput());
  }

  protected async revoke(invitation: Invitation): Promise<void> {
    const slug = this.store.slug();
    if (slug === null) {
      return;
    }
    const confirmed = await this.dialogs.confirm({
      title: $localize`:@@workspaces.invitations.revoke.title:Revoke this invitation?`,
      message: $localize`:@@workspaces.invitations.revoke.message:The link sent to ${invitation.email}:email: stops working. You can send a new invitation later.`,
      confirmLabel: $localize`:@@workspaces.invitations.revoke.confirm:Revoke invitation`,
      tone: 'danger',
    });
    if (!confirmed) {
      return;
    }
    const error = await this.store.revoke(slug, invitation.id);
    if (error !== null && isSuperseded(error)) {
      void this.workspace.refresh();
    } else if (error === null) {
      this.toasts.show({
        tone: 'success',
        message: $localize`:@@workspaces.invitations.revoke.done:The invitation for ${invitation.email}:email: was revoked.`,
      });
    } else if (error.reason === 'NOT_FOUND') {
      this.toasts.show({
        message: $localize`:@@workspaces.invitations.revoke.gone:That invitation was already accepted, revoked or expired.`,
      });
      void this.workspace.refresh();
    } else {
      this.toasts.show({ tone: 'error', message: errorMessage(error) });
      if (isAccessChange(error)) {
        void this.workspace.refresh();
      }
    }
    // The row's button is gone (or the page re-rendered), so continue from the list heading.
    this.focusAfterRender(() => this.listHeading());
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
