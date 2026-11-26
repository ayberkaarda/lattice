import { DatePipe } from '@angular/common';
import {
  Component,
  type ElementRef,
  Injector,
  type OnInit,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { Button, Icon, InputControl } from '../../../../shared/ui';
import {
  WORKSPACE_ORDERINGS,
  type WorkspaceOrdering,
  WorkspacesStore,
} from '../../data/workspaces.store';
import { errorMessage } from '../../errors';
import { RoleBadge } from '../../ui/role-badge';
import { StatePanel } from '../../ui/state-panel';
import { WorkspaceMark } from '../../ui/workspace-mark';
import { newWorkspaceLink, workspaceLink } from '../../workspace-paths';

const ORDERING_LABELS: Readonly<Record<WorkspaceOrdering, string>> = {
  '-created_at': $localize`:@@workspaces.list.sort.newest:Newest first`,
  created_at: $localize`:@@workspaces.list.sort.oldest:Oldest first`,
  name: $localize`:@@workspaces.list.sort.nameAsc:Name, A to Z`,
  '-name': $localize`:@@workspaces.list.sort.nameDesc:Name, Z to A`,
};

function isOrdering(value: string): value is WorkspaceOrdering {
  return (WORKSPACE_ORDERINGS as readonly string[]).includes(value);
}

/** The signed-in user's workspaces: sorted, paged with "Load more", with empty and error states. */
@Component({
  selector: 'app-workspace-list',
  imports: [Button, DatePipe, Icon, InputControl, RoleBadge, RouterLink, StatePanel, WorkspaceMark],
  providers: [WorkspacesStore],
  templateUrl: './workspace-list.html',
  styleUrls: ['../../ui/page.css', './workspace-list.css'],
})
export class WorkspaceList implements OnInit {
  protected readonly store = inject(WorkspacesStore);
  private readonly injector = inject(Injector);

  protected readonly newLink = newWorkspaceLink();
  protected readonly orderings = WORKSPACE_ORDERINGS.map((value) => ({
    value,
    label: ORDERING_LABELS[value],
  }));
  protected readonly skeletons = [0, 1, 2];

  protected readonly error = computed(() => {
    const error = this.store.error();
    return error === null ? '' : errorMessage(error);
  });

  protected readonly moreError = computed(() => {
    const error = this.store.moreError();
    return error === null ? '' : errorMessage(error);
  });

  /** Read out after each load so screen-reader users hear that the list changed. */
  protected readonly announcement = signal('');

  private readonly cards = viewChildren<ElementRef<HTMLAnchorElement>>('card');
  private readonly heading = viewChild<ElementRef<HTMLElement>>('listHeading');

  ngOnInit(): void {
    void this.reload();
  }

  protected link(slug: string): string[] {
    return workspaceLink(slug);
  }

  protected async reload(): Promise<void> {
    await this.store.load();
    this.announce();
  }

  protected async sort(event: Event): Promise<void> {
    const value = (event.target as HTMLSelectElement).value;
    if (isOrdering(value)) {
      await this.store.setOrdering(value);
      this.announce();
    }
  }

  /**
   * Loads the next page and moves focus to its first workspace, so keyboard users continue
   * there; when the button disappears without new workspaces, focus goes to the list heading.
   */
  protected async loadMore(): Promise<void> {
    const before = this.store.items().length;
    await this.store.loadMore();
    if (this.store.moreError() !== null) {
      return;
    }
    const added = this.store.items().length > before;
    if (added) {
      this.announce();
    }
    afterNextRender(
      () => {
        (added ? this.cards()[before] : this.heading())?.nativeElement.focus();
      },
      { injector: this.injector },
    );
  }

  private announce(): void {
    if (this.store.status() !== 'ready') {
      return;
    }
    const count = this.store.items().length;
    this.announcement.set(
      this.store.hasMore()
        ? $localize`:@@workspaces.list.announce.partial:Showing the first ${count}:count: workspaces.`
        : $localize`:@@workspaces.list.announce.all:Showing all ${count}:count: workspaces.`,
    );
  }
}
