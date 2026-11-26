import { DOCUMENT } from '@angular/common';
import {
  afterNextRender,
  booleanAttribute,
  Component,
  computed,
  ElementRef,
  inject,
  input,
  viewChild,
} from '@angular/core';
import { Router } from '@angular/router';

import { AUTH_PATHS } from '../core/auth/auth-routes';
import { AuthStore } from '../core/auth/auth.store';
import type { User } from '../core/http/api-schema';
import { AUTH_SCREENS } from '../features/auth/auth-paths';
import { ThemeService } from '../shared/theme/theme';
import { Button } from '../shared/ui/button/button';
import { MenuOption, MenuPanel, MenuTriggerFor } from '../shared/ui/menu/menu';
import { AccountBadge } from './header-parts';
import { isThemePreference, THEME_OPTIONS, themeLabel } from './theme-options';

/**
 * The signed-in user's menu: workspaces, account settings, a theme submenu and sign out.
 * Loaded after the first render (see the shell's `@defer`), so the menu code stays out of the
 * initial bundle.
 */
@Component({
  selector: 'app-account-menu',
  imports: [AccountBadge, Button, MenuOption, MenuPanel, MenuTriggerFor],
  template: `
    <button
      #trigger
      appButton
      variant="ghost"
      class="account-trigger"
      [appMenuTrigger]="accountMenu.menu"
    >
      <app-account-badge [user]="user()" />
    </button>
    <app-menu #accountMenu (itemSelected)="select($event)">
      <div appMenuItem value="workspaces" i18n="@@shell.account.workspaces">Workspaces</div>
      <div appMenuItem value="account" i18n="@@shell.account.settings">Account settings</div>
      <div appMenuItem value="theme" [submenu]="themeMenu.menu">
        <span i18n="@@shell.account.theme">Theme</span>&ngsp;<span class="menu-meta">{{
          currentTheme()
        }}</span>
      </div>
      <hr />
      <div appMenuItem value="sign-out" i18n="@@shell.account.signOut">Sign out</div>
    </app-menu>
    <app-menu #themeMenu>
      @for (option of options; track option.value) {
        <div
          appMenuItem
          role="menuitemradio"
          [value]="option.value"
          [aria-checked]="theme.preference() === option.value"
        >
          {{ option.label }}
        </div>
      }
    </app-menu>
  `,
  styleUrl: './header-controls.css',
})
export class AccountMenu {
  protected readonly theme = inject(ThemeService);
  private readonly auth = inject(AuthStore);
  private readonly router = inject(Router);

  readonly user = input.required<User>();
  /** Takes focus once shown, because its placeholder had it. */
  readonly claimFocus = input(false, { transform: booleanAttribute });

  protected readonly options = THEME_OPTIONS;
  protected readonly currentTheme = computed(() => themeLabel(this.theme.preference()));

  private readonly trigger = viewChild.required<unknown, ElementRef<HTMLButtonElement>>('trigger', {
    read: ElementRef,
  });

  constructor() {
    const document = inject(DOCUMENT);
    afterNextRender(() => {
      if (this.claimFocus() && document.activeElement === document.body) {
        this.trigger().nativeElement.focus();
      }
    });
  }

  /** Choices made in the theme submenu arrive on this (root) menu as well. */
  protected select(value: string | undefined): void {
    if (isThemePreference(value)) {
      this.theme.setPreference(value);
    } else if (value === 'account') {
      void this.router.navigateByUrl(AUTH_SCREENS.account);
    } else if (value === 'workspaces') {
      void this.router.navigateByUrl(AUTH_PATHS.home);
    } else if (value === 'sign-out') {
      void this.signOut();
    }
  }

  private async signOut(): Promise<void> {
    try {
      await this.auth.logout();
    } catch {
      // The session has ended locally even when the server could not be reached.
    }
  }
}
