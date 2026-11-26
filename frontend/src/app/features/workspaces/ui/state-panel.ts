import { Component, input } from '@angular/core';

import { Icon } from '../../../shared/ui';

/**
 * Empty, notice and error states: a heading, one or two sentences and optional actions
 * (projected). Error panels are alerts, so they are announced when they appear.
 */
@Component({
  selector: 'app-state-panel',
  imports: [Icon],
  template: `
    @if (tone() === 'error') {
      <span class="badge" aria-hidden="true"><app-icon name="alert" /></span>
    }
    @if (level() === 2) {
      <h2 class="heading" tabindex="-1">{{ heading() }}</h2>
    } @else {
      <h3 class="heading" tabindex="-1">{{ heading() }}</h3>
    }
    <p class="message">{{ message() }}</p>
    <div class="actions"><ng-content /></div>
  `,
  styles: `
    :host {
      display: grid;
      justify-items: center;
      gap: var(--space-2);
      padding: var(--space-7) var(--space-5);
      border: 1px dashed var(--color-border-strong);
      border-radius: var(--radius-lg);
      text-align: center;
    }

    :host([data-tone='error']) {
      border: 1px solid var(--color-border);
      background: var(--color-surface);
    }

    :host([data-compact]) {
      padding-block: var(--space-6);
    }

    .badge {
      display: grid;
      place-items: center;
      inline-size: 2.25rem;
      block-size: 2.25rem;
      margin-block-end: var(--space-1);
      border-radius: var(--radius-pill);
      background: var(--color-danger-soft);
      color: var(--color-danger-text);
    }

    .heading {
      font-family: var(--font-sans);
      font-size: var(--text-lg);
      font-weight: var(--weight-semibold);
      letter-spacing: 0;
    }

    .heading:focus {
      outline: none;
    }

    .message {
      max-inline-size: 44ch;
      color: var(--color-text-muted);
    }

    .actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: var(--space-2);
      margin-block-start: var(--space-3);
    }

    .actions:empty {
      display: none;
    }
  `,
  host: {
    '[attr.data-tone]': 'tone()',
    '[attr.data-compact]': 'compact() ? "" : null',
    '[attr.role]': 'tone() === "error" ? "alert" : null',
  },
})
export class StatePanel {
  readonly heading = input.required<string>();
  readonly message = input.required<string>();
  readonly tone = input<'neutral' | 'error'>('neutral');
  readonly level = input<2 | 3>(2);
  readonly compact = input(false);
}
