import { Component, computed, input } from '@angular/core';

import { categoryForKey, initialsOf } from '../../../shared/ui';

/**
 * A workspace's monogram on its palette hue (derived from the id, so it never changes when the
 * workspace is renamed). Decorative: the name is always shown next to it.
 */
@Component({
  selector: 'app-workspace-mark',
  template: `{{ initials() }}`,
  styles: `
    :host {
      display: inline-grid;
      flex: none;
      place-items: center;
      inline-size: 2.5rem;
      block-size: 2.5rem;
      border-radius: var(--radius-md);
      background: var(--cat-soft);
      color: var(--cat);
      font-family: var(--font-serif);
      font-size: var(--text-lg);
      font-weight: 560;
      line-height: 1;
      letter-spacing: 0.01em;
      user-select: none;
    }

    :host([data-size='lg']) {
      inline-size: 3rem;
      block-size: 3rem;
      border-radius: var(--radius-lg);
      font-size: var(--text-xl);
    }

    @media (forced-colors: active) {
      :host {
        border: 1px solid CanvasText;
      }
    }
  `,
  host: {
    'aria-hidden': 'true',
    '[attr.data-cat]': 'category()',
    '[attr.data-size]': 'size()',
  },
})
export class WorkspaceMark {
  readonly name = input.required<string>();
  readonly colorKey = input.required<string>();
  readonly size = input<'md' | 'lg'>('md');

  protected readonly initials = computed(() => initialsOf(this.name()));
  protected readonly category = computed(() => categoryForKey(this.colorKey()));
}
