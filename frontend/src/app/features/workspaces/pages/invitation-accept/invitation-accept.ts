import {
  Component,
  type ElementRef,
  Injector,
  type OnInit,
  afterNextRender,
  computed,
  effect,
  inject,
  untracked,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';

import { AUTH_PATHS, RETURN_URL_PARAM } from '../../../../core/auth/auth-routes';
import { PendingFragment } from '../../../../core/auth/pending-fragment';
import { Button, Icon } from '../../../../shared/ui';
import { InvitationAcceptStore } from '../../data/invitation-accept.store';
import { tokenFromFragment } from '../../data/invitation-token';
import { errorMessage } from '../../errors';
import { ROLE_LABELS } from '../../roles';
import { INVITATION_PATH, workspaceLink } from '../../workspace-paths';

/**
 * Landing page of an invitation link (`…/invitations/accept#token=…`). The token is read from
 * the fragment, kept in memory and removed from the address bar; it is posted only when the
 * signed-in invitee chooses to accept.
 */
@Component({
  selector: 'app-invitation-accept',
  imports: [Button, Icon, RouterLink],
  providers: [InvitationAcceptStore],
  templateUrl: './invitation-accept.html',
  styleUrl: './invitation-accept.css',
})
export class InvitationAccept implements OnInit {
  protected readonly store = inject(InvitationAcceptStore);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly pending = inject(PendingFragment);
  private readonly injector = inject(Injector);

  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');

  protected readonly homeLink = workspaceLink();
  protected readonly verifyLink = AUTH_PATHS.verifyEmail;

  protected readonly joinedLink = computed(() => {
    const workspace = this.store.workspace();
    return workspace === null ? this.homeLink : workspaceLink(workspace.slug);
  });
  protected readonly joinedRole = computed(() => {
    const workspace = this.store.workspace();
    return workspace === null ? '' : ROLE_LABELS[workspace.role];
  });
  protected readonly failure = computed(() => {
    const error = this.store.error();
    return error === null ? '' : errorMessage(error);
  });

  constructor() {
    // Each new state moves focus to its heading, so screen readers announce what happened.
    effect(() => {
      this.store.view();
      untracked(() => {
        afterNextRender(
          () => {
            this.heading()?.nativeElement.focus();
          },
          { injector: this.injector },
        );
      });
    });
  }

  ngOnInit(): void {
    // A direct signed-in visit carries the fragment; after the sign-in detour the guard kept it.
    const fragment = this.route.snapshot.fragment;
    const token = tokenFromFragment(fragment ?? this.pending.claim(INVITATION_PATH));
    if (fragment !== null) {
      // Drop the token from the address bar and history; it stays in memory only.
      void this.router.navigate([], { relativeTo: this.route, replaceUrl: true });
    }
    void this.store.start(token);
  }

  protected accept(): void {
    void this.store.accept();
  }

  protected confirmAndRetry(): void {
    void this.store.confirmAndRetry();
  }

  /** Signs out, then opens the sign-in page that returns here; the token stays in memory. */
  protected async switchAccount(): Promise<void> {
    await this.store.switchAccount();
    void this.router.navigate([AUTH_PATHS.login], {
      queryParams: { [RETURN_URL_PARAM]: this.returnUrl() },
    });
  }

  /** This page without the fragment: the token never travels in a URL. */
  private returnUrl(): string {
    return this.router.url.split('#')[0] ?? AUTH_PATHS.home;
  }
}
