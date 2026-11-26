import { DatePipe } from '@angular/common';
import { Component, computed, effect, inject, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';

import { Avatar, Button } from '../../../../shared/ui';
import { MembersStore } from '../../data/members.store';
import { WorkspaceStore } from '../../data/workspace.store';
import { ROLE_SUMMARIES } from '../../roles';
import { RoleBadge } from '../../ui/role-badge';
import { workspaceLink } from '../../workspace-paths';

/** How many member avatars the overview shows before "and N more". */
export const MEMBER_PREVIEW_COUNT = 8;

const PLAN_LABELS = {
  free: $localize`:@@workspaces.plan.free:Free`,
  team: $localize`:@@workspaces.plan.team:Team`,
} as const;

/**
 * Landing section of a workspace: where maps will live, the caller's role and who else is in it.
 * Maps do not exist yet, so the maps area says so instead of showing a list.
 */
@Component({
  selector: 'app-workspace-overview',
  imports: [Avatar, Button, DatePipe, RoleBadge, RouterLink],
  providers: [MembersStore],
  templateUrl: './workspace-overview.html',
  styleUrls: ['../../ui/page.css', './workspace-overview.css'],
})
export class WorkspaceOverview {
  protected readonly workspace = inject(WorkspaceStore);
  protected readonly members = inject(MembersStore);

  protected readonly preview = computed(() => this.members.items().slice(0, MEMBER_PREVIEW_COUNT));
  protected readonly hiddenCount = computed(
    () => this.members.items().length - this.preview().length,
  );
  protected readonly memberCount = computed(() => {
    const count = this.members.items().length;
    return this.members.hasMore()
      ? $localize`:@@workspaces.overview.members.countMany:${count}:count:+ members`
      : count === 1
        ? $localize`:@@workspaces.overview.members.countOne:1 member`
        : $localize`:@@workspaces.overview.members.count:${count}:count: members`;
  });
  protected readonly roleSummary = computed(() => {
    const role = this.workspace.role();
    return role === null ? '' : ROLE_SUMMARIES[role];
  });
  protected readonly plan = computed(() => {
    const plan = this.workspace.workspace()?.plan;
    return plan === undefined ? '' : PLAN_LABELS[plan];
  });
  protected readonly membersLink = computed(() =>
    workspaceLink(this.workspace.slug() ?? '', 'members'),
  );

  constructor() {
    effect(() => {
      const slug = this.workspace.slug();
      if (slug !== null) {
        untracked(() => {
          void this.members.load(slug);
        });
      }
    });
  }

  protected retryMembers(): void {
    void this.members.reload();
  }
}
