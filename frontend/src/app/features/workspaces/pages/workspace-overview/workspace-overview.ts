import { DatePipe } from '@angular/common';
import { Component, computed, effect, inject, untracked } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';

import type { MapSummary } from '../../../../core/http/api-schema';
import {
  Avatar,
  Button,
  DialogService,
  Icon,
  MENU_IMPORTS,
  ToastService,
} from '../../../../shared/ui';
import { mapLink } from '../../../map-editor/map-paths';
import { MembersStore } from '../../data/members.store';
import { WorkspaceStore } from '../../data/workspace.store';
import { ROLE_SUMMARIES } from '../../roles';
import { errorMessage } from '../../errors';
import { RelativeTimePipe } from '../../ui/relative-time.pipe';
import { RoleBadge } from '../../ui/role-badge';
import { workspaceLink } from '../../workspace-paths';
import { NewMapDialog, type NewMapDialogData } from './new-map-dialog';
import { WorkspaceMaps } from './workspace-maps';

/** How many member avatars the overview shows before "and N more". */
export const MEMBER_PREVIEW_COUNT = 8;

const PLAN_LABELS = {
  free: $localize`:@@workspaces.plan.free:Free`,
  team: $localize`:@@workspaces.plan.team:Team`,
} as const;

/**
 * Landing section of a workspace: its maps (open, create, archive), the caller's role and who
 * else is in it. Owners and editors create maps; only owners archive them.
 */
@Component({
  selector: 'app-workspace-overview',
  imports: [
    Avatar,
    Button,
    DatePipe,
    Icon,
    ...MENU_IMPORTS,
    RelativeTimePipe,
    RoleBadge,
    RouterLink,
  ],
  providers: [MembersStore, WorkspaceMaps],
  templateUrl: './workspace-overview.html',
  styleUrls: ['../../ui/page.css', './workspace-overview.css'],
})
export class WorkspaceOverview {
  protected readonly workspace = inject(WorkspaceStore);
  protected readonly members = inject(MembersStore);
  protected readonly maps = inject(WorkspaceMaps);
  private readonly dialogs = inject(DialogService);
  private readonly toasts = inject(ToastService);
  private readonly router = inject(Router);

  protected readonly skeletons = [1, 2, 3];
  /** One clock for the whole list, so relative times agree with each other. */
  protected readonly now = Date.now();
  protected readonly canCreate = computed(() => {
    const role = this.workspace.role();
    return role === 'owner' || role === 'editor';
  });
  protected readonly canArchive = computed(() => this.workspace.role() === 'owner');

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
          void this.maps.load(slug);
        });
      }
    });
  }

  protected retryMembers(): void {
    void this.members.reload();
  }

  protected mapLink(mapId: string): string[] {
    return mapLink(this.workspace.slug() ?? '', mapId);
  }

  protected nodeCount(count: number): string {
    return count === 1
      ? $localize`:@@workspaces.overview.maps.nodeOne:1 node`
      : $localize`:@@workspaces.overview.maps.nodes:${count}:count: nodes`;
  }

  protected actionsLabel(title: string): string {
    return $localize`:@@workspaces.overview.maps.actions:Actions for ${title}:title:`;
  }

  protected reloadMaps(): void {
    void this.maps.reload();
  }

  protected loadMoreMaps(): void {
    void this.maps.loadMore();
  }

  protected async newMap(): Promise<void> {
    const slug = this.workspace.slug();
    if (slug === null) {
      return;
    }
    const ref = this.dialogs.open<MapSummary, NewMapDialogData>(NewMapDialog, {
      data: { slug },
      size: 'sm',
    });
    const map = await firstValueFrom(ref.closed);
    if (map !== undefined) {
      await this.router.navigate(mapLink(slug, map.id));
    }
  }

  protected async archive(map: MapSummary): Promise<void> {
    const error = await this.maps.archive(map);
    if (error !== null) {
      this.toasts.show({ tone: 'error', message: errorMessage(error) });
      return;
    }
    this.toasts.show({
      tone: 'success',
      message: $localize`:@@workspaces.overview.maps.archived:${map.title}:title: was archived.`,
      actionLabel: $localize`:@@workspaces.overview.maps.undoArchive:Undo`,
      action: () => {
        void this.restore(map);
      },
    });
  }

  private async restore(map: MapSummary): Promise<void> {
    const error = await this.maps.restore(map);
    if (error !== null) {
      this.toasts.show({ tone: 'error', message: errorMessage(error) });
    }
  }
}
