import { Component, computed, inject, input } from '@angular/core';

import type { User } from '../core/http/api-schema';
import { ThemeService } from '../shared/theme/theme';
import { Avatar } from '../shared/ui/avatar/avatar';
import { Icon } from '../shared/ui/icon/icon';
import { themeLabel } from './theme-options';

/**
 * Content of the account button: avatar, name (hidden on narrow screens but kept in the
 * accessible name) and a chevron. Shared by the real menu button and its placeholder.
 */
@Component({
  selector: 'app-account-badge',
  imports: [Avatar, Icon],
  template: `
    <app-avatar [name]="user().display_name" [colorKey]="user().id" size="sm" decorative />
    <span class="label" i18n="@@shell.account.trigger"
      ><span class="visually-hidden">Account menu for </span
      ><span class="name">{{ user().display_name }}</span></span
    >
    <app-icon name="chevron-down" class="chevron" />
  `,
  styleUrl: './header-parts.css',
  host: { class: 'badge' },
})
export class AccountBadge {
  readonly user = input.required<User>();
}

/** Content of the guest theme button: a half-filled circle and the current choice. */
@Component({
  selector: 'app-theme-badge',
  template: `
    <svg class="glyph" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="5.75" />
      <path d="M8 2.25a5.75 5.75 0 0 1 0 11.5z" />
    </svg>
    <span class="theme-name">{{ label() }}</span>
  `,
  styleUrl: './header-parts.css',
  host: { class: 'badge' },
})
export class ThemeBadge {
  private readonly theme = inject(ThemeService);

  protected readonly label = computed(() => themeLabel(this.theme.preference()));
}
