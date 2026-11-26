import {
  Component,
  type ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';

import { Button, FORM_FIELD_IMPORTS, Icon, ToastService } from '../../../../shared/ui';
import { WorkspacesStore } from '../../data/workspaces.store';
import { errorMessage, hasFieldError } from '../../errors';
import { UNSUPPORTED_NAME, workspaceNameProblem } from '../../name-rules';
import { workspaceLink } from '../../workspace-paths';

/** Form that creates a workspace and opens it. */
@Component({
  selector: 'app-workspace-create',
  imports: [Button, ...FORM_FIELD_IMPORTS, Icon, RouterLink],
  providers: [WorkspacesStore],
  templateUrl: './workspace-create.html',
  styleUrls: ['../../ui/page.css', './workspace-create.css'],
})
export class WorkspaceCreate {
  protected readonly store = inject(WorkspacesStore);
  private readonly router = inject(Router);
  private readonly toasts = inject(ToastService);
  private readonly injector = inject(Injector);

  protected readonly listLink = workspaceLink();
  protected readonly name = signal('');
  private readonly submitted = signal(false);

  private readonly nameInput = viewChild.required<ElementRef<HTMLInputElement>>('nameInput');
  private readonly banner = viewChild<ElementRef<HTMLElement>>('banner');

  protected readonly nameError = computed(() => {
    const error = this.store.createError();
    if (hasFieldError(error, 'name')) {
      return UNSUPPORTED_NAME;
    }
    return this.submitted() ? workspaceNameProblem(this.name()) : null;
  });

  /** A server failure that is not about the name field. */
  protected readonly formError = computed(() => {
    const error = this.store.createError();
    return error === null || hasFieldError(error, 'name') ? null : errorMessage(error);
  });

  constructor() {
    afterNextRender(() => {
      this.nameInput().nativeElement.focus();
    });
  }

  protected onInput(event: Event): void {
    this.name.set((event.target as HTMLInputElement).value);
    if (hasFieldError(this.store.createError(), 'name')) {
      this.store.clearCreateError();
    }
  }

  protected async submit(event: Event): Promise<void> {
    event.preventDefault();
    this.submitted.set(true);
    if (workspaceNameProblem(this.name()) !== null) {
      this.nameInput().nativeElement.focus();
      return;
    }
    const workspace = await this.store.create(this.name().trim());
    if (workspace === null) {
      this.focusProblem();
      return;
    }
    this.toasts.show({
      tone: 'success',
      message: $localize`:@@workspaces.create.done:Workspace “${workspace.name}:name:” created.`,
    });
    await this.router.navigate(workspaceLink(workspace.slug));
  }

  private focusProblem(): void {
    afterNextRender(
      () => {
        if (this.nameError() !== null) {
          this.nameInput().nativeElement.focus();
        } else {
          this.banner()?.nativeElement.focus();
        }
      },
      { injector: this.injector },
    );
  }
}
