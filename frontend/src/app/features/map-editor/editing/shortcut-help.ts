import { DialogRef } from '@angular/cdk/dialog';
import { Component, inject } from '@angular/core';

import { Button, DIALOG_IMPORTS } from '../../../shared/ui';
import { KEYBOARD_EXIT_HINT, SHORTCUT_GROUPS } from './shortcuts';

/** The in-app keyboard reference (spec 5.5), including how focus leaves the canvas. */
@Component({
  selector: 'app-shortcut-help',
  imports: [Button, ...DIALOG_IMPORTS],
  template: `
    <app-dialog [title]="title">
      <p class="exit">{{ exitHint }}</p>
      @for (group of groups; track group.title) {
        <section class="group" [attr.aria-label]="group.title">
          <h3 class="group-title">{{ group.title }}</h3>
          <dl class="rows">
            @for (row of group.rows; track row.description) {
              <div class="row">
                <dt class="keys">
                  @for (combo of row.keys; track $index; let last = $last) {
                    <span class="combo">
                      @for (key of combo; track $index; let lastKey = $last) {
                        <kbd>{{ key }}</kbd>
                        @if (!lastKey) {
                          <span class="plus" aria-hidden="true">+</span>
                        }
                      }
                    </span>
                    @if (!last) {
                      <span class="or">{{ or }}</span>
                    }
                  }
                </dt>
                <dd class="description">{{ row.description }}</dd>
              </div>
            }
          </dl>
        </section>
      }
      <div appDialogActions>
        <button appButton cdkFocusInitial (click)="ref.close()" i18n="@@mapEditor.help.close">
          Close
        </button>
      </div>
    </app-dialog>
  `,
  styles: `
    .exit {
      padding: var(--space-3) var(--space-4);
      border-radius: var(--radius-md);
      background: var(--color-accent-soft);
      color: var(--color-text);
      font-size: var(--text-sm);
    }

    .group {
      display: grid;
      gap: var(--space-2);
      margin-block-start: var(--space-2);
    }

    .group-title {
      color: var(--color-text-muted);
      font-family: var(--font-sans);
      font-size: var(--text-xs);
      font-weight: var(--weight-semibold);
      letter-spacing: var(--tracking-caps);
      text-transform: uppercase;
    }

    .rows {
      display: grid;
      margin: 0;
    }

    .row {
      display: grid;
      grid-template-columns: 11rem minmax(0, 1fr);
      align-items: baseline;
      gap: var(--space-3);
      padding-block: var(--space-2);
      border-block-start: 1px solid var(--color-border);
    }

    .keys {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--space-1);
    }

    .combo {
      display: inline-flex;
      align-items: center;
      gap: var(--space-0);
    }

    .plus,
    .or {
      color: var(--color-text-muted);
      font-size: var(--text-xs);
    }

    .description {
      margin: 0;
      font-size: var(--text-sm);
    }

    @media (max-width: 30rem) {
      .row {
        grid-template-columns: minmax(0, 1fr);
        gap: var(--space-1);
      }
    }
  `,
})
export class ShortcutHelp {
  protected readonly ref = inject(DialogRef);
  protected readonly title = $localize`:@@mapEditor.help.title:Keyboard shortcuts`;
  protected readonly exitHint = KEYBOARD_EXIT_HINT;
  protected readonly or = $localize`:@@mapEditor.help.or:or`;
  protected readonly groups = SHORTCUT_GROUPS;
}
