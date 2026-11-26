import { Component, computed, effect, inject, input, untracked } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';

import { Button, Icon } from '../../../../shared/ui';
import { WorkspaceStore } from '../../data/workspace.store';
import { errorMessage } from '../../errors';
import { RoleBadge } from '../../ui/role-badge';
import { StatePanel } from '../../ui/state-panel';
import { WorkspaceMark } from '../../ui/workspace-mark';
import { workspaceLink } from '../../workspace-paths';

/**
 * Frame of one workspace: its name, the caller's role and the section tabs. Provides the
 * {@link WorkspaceStore} that the sections share. Sections only the owner may use are left out
 * of the tabs for other roles; the pages themselves also check the role.
 */
@Component({
  selector: 'app-workspace-shell',
  imports: [
    Button,
    Icon,
    RoleBadge,
    RouterLink,
    RouterLinkActive,
    RouterOutlet,
    StatePanel,
    WorkspaceMark,
  ],
  providers: [WorkspaceStore],
  templateUrl: './workspace-shell.html',
  styleUrls: ['../../ui/page.css', './workspace-shell.css'],
})
export class WorkspaceShell {
  protected readonly store = inject(WorkspaceStore);

  /** Route parameter, bound by the router. */
  readonly slug = input.required<string>();

  protected readonly listLink = workspaceLink();
  protected readonly overviewLink = computed(() => workspaceLink(this.slug()));
  protected readonly membersLink = computed(() => workspaceLink(this.slug(), 'members'));
  protected readonly invitationsLink = computed(() => workspaceLink(this.slug(), 'invitations'));
  protected readonly settingsLink = computed(() => workspaceLink(this.slug(), 'settings'));

  protected readonly notFound = computed(() => this.store.error()?.reason === 'NOT_FOUND');
  protected readonly error = computed(() => {
    const error = this.store.error();
    return error === null ? '' : errorMessage(error);
  });

  constructor() {
    effect(() => {
      const slug = this.slug();
      untracked(() => {
        void this.store.load(slug);
      });
    });
  }

  protected retry(): void {
    void this.store.load(this.slug());
  }
}
