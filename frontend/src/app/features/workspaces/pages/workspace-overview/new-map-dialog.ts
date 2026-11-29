import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { Component, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { type ApiError, toApiError } from '../../../../core/http/api-error';
import type { MapSummary } from '../../../../core/http/api-schema';
import { MapsApi } from '../../../../core/http/maps-api';
import { Button, DIALOG_IMPORTS, FORM_FIELD_IMPORTS, Icon } from '../../../../shared/ui';
import { errorMessage, hasFieldError } from '../../errors';

export interface NewMapDialogData {
  readonly slug: string;
}

/** Longest map title the server accepts. */
export const MAP_TITLE_MAX = 200;

/** Problem with a map title, or null when it can be sent. */
export function mapTitleProblem(title: string): string | null {
  const trimmed = title.trim();
  if (trimmed === '') {
    return $localize`:@@workspaces.newMap.title.required:Give the map a title.`;
  }
  if (trimmed.length > MAP_TITLE_MAX) {
    return $localize`:@@workspaces.newMap.title.tooLong:Use at most ${MAP_TITLE_MAX}:max: characters.`;
  }
  return null;
}

/**
 * Asks for a title and creates the map (and its root node, named after the title). Closes with
 * the new map, or with nothing when cancelled. Errors stay in the dialog.
 */
@Component({
  selector: 'app-new-map-dialog',
  imports: [Button, ...DIALOG_IMPORTS, ...FORM_FIELD_IMPORTS, Icon],
  template: `
    <form novalidate (submit)="submit($event)">
      <app-dialog [title]="heading">
        <p class="copy" i18n="@@workspaces.newMap.copy">
          The title also names the central idea of the map. Everyone in the workspace can open it.
        </p>
        @if (formError(); as message) {
          <div class="banner" role="alert">
            <app-icon name="alert" />
            <span>{{ message }}</span>
          </div>
        }
        <app-form-field
          label="Title"
          i18n-label="@@workspaces.newMap.title.label"
          [error]="titleError()"
        >
          <input
            appInput
            cdkFocusInitial
            type="text"
            name="title"
            autocomplete="off"
            required
            [attr.maxlength]="max"
            [value]="title()"
            (input)="onInput($event)"
          />
        </app-form-field>
        <div appDialogActions>
          <button appButton (click)="ref.close()" i18n="@@workspaces.newMap.cancel">Cancel</button>
          <button
            appButton
            type="submit"
            [variant]="'primary'"
            [loading]="creating()"
            i18n="@@workspaces.newMap.submit"
          >
            Create map
          </button>
        </div>
      </app-dialog>
    </form>
  `,
  styles: `
    .copy {
      color: var(--color-text-muted);
    }

    .banner {
      display: flex;
      align-items: flex-start;
      gap: var(--space-2);
      padding: var(--space-3) var(--space-4);
      border-radius: var(--radius-md);
      background: var(--color-danger-soft);
      color: var(--color-danger-text);
      font-size: var(--text-sm);
    }
  `,
})
export class NewMapDialog {
  protected readonly data = inject<NewMapDialogData>(DIALOG_DATA);
  protected readonly ref = inject<DialogRef<MapSummary>>(DialogRef);
  private readonly api = inject(MapsApi);

  protected readonly heading = $localize`:@@workspaces.newMap.heading:New map`;
  protected readonly max = MAP_TITLE_MAX;
  protected readonly title = signal('');
  protected readonly creating = signal(false);
  private readonly submitted = signal(false);
  private readonly error = signal<ApiError | null>(null);

  protected readonly titleError = computed(() => {
    if (hasFieldError(this.error(), 'title')) {
      return $localize`:@@workspaces.newMap.title.invalid:This title cannot be used.`;
    }
    return this.submitted() ? mapTitleProblem(this.title()) : null;
  });

  protected readonly formError = computed(() => {
    const error = this.error();
    return error === null || hasFieldError(error, 'title') ? null : errorMessage(error);
  });

  protected onInput(event: Event): void {
    this.title.set((event.target as HTMLInputElement).value);
    this.error.set(null);
  }

  protected async submit(event: Event): Promise<void> {
    event.preventDefault();
    this.submitted.set(true);
    if (this.creating() || mapTitleProblem(this.title()) !== null) {
      return;
    }
    this.creating.set(true);
    this.error.set(null);
    try {
      const map = await firstValueFrom(
        this.api.create(this.data.slug, { title: this.title().trim() }),
      );
      this.ref.close(map);
    } catch (caught: unknown) {
      this.error.set(toApiError(caught));
    } finally {
      this.creating.set(false);
    }
  }
}
