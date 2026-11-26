import {
  Component,
  type ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  linkedSignal,
  signal,
  viewChild,
} from '@angular/core';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';

import type { ApiError } from '../../../../core/http/api-error';
import {
  Button,
  DialogService,
  FORM_FIELD_IMPORTS,
  Icon,
  ToastService,
} from '../../../../shared/ui';
import { WorkspaceStore } from '../../data/workspace.store';
import { errorMessage, hasFieldError, isAccessChange, isSuperseded } from '../../errors';
import { UNSUPPORTED_NAME, workspaceNameProblem } from '../../name-rules';
import { StatePanel } from '../../ui/state-panel';
import { WORKSPACES_PATH, workspaceLink } from '../../workspace-paths';
import { DeleteWorkspaceDialog, type DeleteWorkspaceDialogData } from './delete-workspace-dialog';

/** Owner settings: rename the workspace, or delete it after typing its name. */
@Component({
  selector: 'app-settings-page',
  imports: [Button, ...FORM_FIELD_IMPORTS, Icon, StatePanel],
  templateUrl: './settings-page.html',
  styleUrls: ['../../ui/page.css', './settings-page.css'],
})
export class SettingsPage {
  protected readonly store = inject(WorkspaceStore);
  private readonly dialogs = inject(DialogService);
  private readonly toasts = inject(ToastService);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);

  private readonly nameInput = viewChild<ElementRef<HTMLInputElement>>('nameInput');
  private readonly renameBanner = viewChild<ElementRef<HTMLElement>>('renameBanner');
  private readonly deleteBanner = viewChild<ElementRef<HTMLElement>>('deleteBanner');

  /** The draft follows the saved name until the owner edits it. */
  protected readonly name = linkedSignal(() => this.store.workspace()?.name ?? '');
  private readonly submitted = signal(false);
  private readonly renameError = signal<ApiError | null>(null);
  protected readonly deleteError = signal<string | null>(null);

  protected readonly address = computed(() => `${WORKSPACES_PATH}/${this.store.slug() ?? ''}`);
  protected readonly unchanged = computed(
    () => this.name().trim() === (this.store.workspace()?.name ?? ''),
  );
  protected readonly nameError = computed(() => {
    if (hasFieldError(this.renameError(), 'name')) {
      return UNSUPPORTED_NAME;
    }
    return this.submitted() ? workspaceNameProblem(this.name()) : null;
  });
  protected readonly renameFailure = computed(() => {
    const error = this.renameError();
    return error === null || hasFieldError(error, 'name') ? null : errorMessage(error);
  });

  protected onInput(event: Event): void {
    this.name.set((event.target as HTMLInputElement).value);
    this.renameError.set(null);
  }

  protected async rename(event: Event): Promise<void> {
    event.preventDefault();
    this.submitted.set(true);
    this.renameError.set(null);
    if (workspaceNameProblem(this.name()) !== null) {
      this.nameInput()?.nativeElement.focus();
      return;
    }
    if (this.unchanged()) {
      return;
    }
    const error = await this.store.rename(this.name().trim());
    if (error !== null && isSuperseded(error)) {
      // The account changed meanwhile: nothing to report, read the workspace again.
      void this.store.refresh();
      return;
    }
    if (error !== null) {
      this.renameError.set(error);
      if (isAccessChange(error)) {
        void this.store.refresh();
      }
      this.focusAfterRender(() =>
        this.nameError() === null ? this.renameBanner() : this.nameInput(),
      );
      return;
    }
    this.submitted.set(false);
    this.toasts.show({
      tone: 'success',
      message: $localize`:@@workspaces.settings.rename.done:The workspace is now called “${this.store.workspace()?.name ?? ''}:name:”.`,
    });
  }

  /**
   * Deletes the workspace the dialog named. Its slug and name are fixed before asking, so the
   * delete targets the confirmed workspace even if another one opens meanwhile.
   */
  protected async remove(): Promise<void> {
    const workspace = this.store.workspace();
    if (workspace === null) {
      return;
    }
    const { slug, name } = workspace;
    this.deleteError.set(null);
    const ref = this.dialogs.open<boolean, DeleteWorkspaceDialogData, DeleteWorkspaceDialog>(
      DeleteWorkspaceDialog,
      { data: { name }, size: 'sm' },
    );
    if ((await firstValueFrom(ref.closed)) !== true) {
      return;
    }
    const error = await this.store.remove(slug);
    const stillOpen = this.store.slug() === slug;
    if (error !== null && isSuperseded(error)) {
      void this.store.refresh();
      return;
    }
    if (error !== null) {
      if (stillOpen) {
        this.deleteError.set(errorMessage(error));
        if (isAccessChange(error)) {
          void this.store.refresh();
        }
        this.focusAfterRender(() => this.deleteBanner());
      } else {
        this.toasts.show({ tone: 'error', message: errorMessage(error) });
      }
      return;
    }
    this.toasts.show({
      tone: 'success',
      message: $localize`:@@workspaces.settings.delete.done:“${name}:name:” was deleted.`,
    });
    if (stillOpen) {
      await this.router.navigate(workspaceLink());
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
