import { DOCUMENT } from '@angular/common';
import {
  afterNextRender,
  Component,
  computed,
  DestroyRef,
  inject,
  Injector,
  signal,
} from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';

import { AUTH_PATHS } from './core/auth/auth-routes';
import { AuthStore, type SessionEndCause } from './core/auth/auth.store';
import { ThemeService } from './shared/theme/theme';
import { Button } from './shared/ui/button/button';
import { AccountMenu } from './shell/account-menu';
import { AccountBadge, ThemeBadge } from './shell/header-parts';
import { ThemeMenu } from './shell/theme-menu';
import { themeTriggerLabel } from './shell/theme-options';

const SESSION_END_MESSAGES: Readonly<Record<SessionEndCause, string>> = {
  logout: $localize`:@@shell.session.logout:You are signed out.`,
  expired: $localize`:@@shell.session.expired:Your session has ended. Sign in again to continue.`,
  remote: $localize`:@@shell.session.remote:You were signed out in another tab.`,
};

/**
 * Application shell: skip link, site header with the account menu and theme switch, and the
 * routed main region. After each in-app navigation focus moves to the new page's heading, so
 * screen-reader and keyboard users start reading at the new content.
 *
 * The header menus (and the overlay and menu code they need) load once the browser is idle or
 * on the first interaction; until then an identical-looking placeholder button is shown.
 * The toast service is loaded the first time a session ends.
 */
@Component({
  selector: 'app-root',
  imports: [
    AccountBadge,
    AccountMenu,
    Button,
    RouterLink,
    RouterLinkActive,
    RouterOutlet,
    ThemeBadge,
    ThemeMenu,
  ],
  templateUrl: './app.html',
  styleUrls: ['./app.css', './shell/header-controls.css'],
})
export class App {
  private readonly auth = inject(AuthStore);
  private readonly theme = inject(ThemeService);
  private readonly router = inject(Router);
  private readonly document = inject(DOCUMENT);
  private readonly injector = inject(Injector);

  protected readonly home = AUTH_PATHS.home;
  protected readonly user = computed(() => (this.auth.isAuthenticated() ? this.auth.user() : null));
  protected readonly themeTriggerLabel = computed(() => themeTriggerLabel(this.theme.preference()));
  /** Whether a header placeholder had focus, so the loaded menu button takes it over. */
  protected readonly placeholderFocused = signal(false);
  private destroyed = false;

  constructor() {
    const destroyRef = inject(DestroyRef);
    const sessionEnded = this.auth.sessionEnded$.subscribe((cause) => {
      void this.announceSessionEnd(cause);
    });
    let first = true;
    const navigations = this.router.events
      .pipe(filter((event) => event instanceof NavigationEnd))
      .subscribe(() => {
        if (first) {
          first = false;
          return;
        }
        afterNextRender(
          () => {
            this.focusPage();
          },
          { injector: this.injector },
        );
      });
    destroyRef.onDestroy(() => {
      this.destroyed = true;
      sessionEnded.unsubscribe();
      navigations.unsubscribe();
    });
  }

  protected skipToMain(event: Event): void {
    event.preventDefault();
    this.document.getElementById('main')?.focus();
  }

  private async announceSessionEnd(cause: SessionEndCause): Promise<void> {
    const { ToastService } = await import('./shared/ui/toast/toast.service');
    if (this.destroyed) {
      return;
    }
    this.injector.get(ToastService).show({
      message: SESSION_END_MESSAGES[cause],
      tone: cause === 'logout' ? 'success' : 'info',
    });
  }

  /** Focuses the page heading, or the main region when the page has none. */
  private focusPage(): void {
    const main = this.document.getElementById('main');
    if (main === null || main.contains(this.document.activeElement)) {
      return;
    }
    const target = main.querySelector('h1') ?? main;
    if (!target.hasAttribute('tabindex')) {
      target.setAttribute('tabindex', '-1');
    }
    target.focus();
  }
}
