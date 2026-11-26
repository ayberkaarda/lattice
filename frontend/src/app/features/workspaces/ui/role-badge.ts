import { Component, computed, input } from '@angular/core';

import type { Role } from '../../../core/http/api-schema';
import { ROLE_LABELS } from '../roles';

/** A role as a quiet pill; owners get the accent tint so they stand out in member lists. */
@Component({
  selector: 'app-role-badge',
  template: `{{ label() }}`,
  styles: `
    :host {
      display: inline-flex;
      align-items: center;
      block-size: 1.375rem;
      padding-inline: var(--space-2);
      border: 1px solid var(--color-border);
      border-radius: var(--radius-pill);
      background: var(--color-surface-sunken);
      color: var(--color-text-muted);
      font-size: var(--text-xs);
      font-weight: var(--weight-medium);
      line-height: 1;
      white-space: nowrap;
    }

    :host([data-role='owner']) {
      border-color: transparent;
      background: var(--color-accent-soft);
      color: var(--color-accent-text);
    }

    @media (forced-colors: active) {
      :host {
        border-color: CanvasText;
      }
    }
  `,
  host: { '[attr.data-role]': 'role()' },
})
export class RoleBadge {
  readonly role = input.required<Role>();

  protected readonly label = computed(() => ROLE_LABELS[this.role()]);
}
