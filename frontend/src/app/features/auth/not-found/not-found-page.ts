import { Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';

import { AUTH_PATHS } from '../../../core/auth/auth-routes';
import { AuthStore } from '../../../core/auth/auth.store';
import { Button } from '../../../shared/ui';
import { AUTH_SCREENS } from '../auth-paths';
import { AuthCard } from '../ui/auth-card';

/** Shown for any URL the app does not know. */
@Component({
  selector: 'app-not-found-page',
  imports: [AuthCard, Button, RouterLink],
  template: `
    <app-auth-card
      i18n-heading="@@notFound.heading"
      heading="Page not found"
      i18n-lead="@@notFound.lead"
      lead="The address may be mistyped, or the page was moved or deleted."
    >
      @if (signedIn()) {
        <a
          appButton
          variant="primary"
          size="lg"
          class="submit"
          [routerLink]="home"
          i18n="@@notFound.home"
          >Go to your workspaces</a
        >
      } @else {
        <a
          appButton
          variant="primary"
          size="lg"
          class="submit"
          [routerLink]="login"
          i18n="@@notFound.signIn"
          >Go to sign in</a
        >
      }
    </app-auth-card>
  `,
  styleUrl: '../auth-form.css',
})
export class NotFoundPage {
  private readonly auth = inject(AuthStore);

  protected readonly home = AUTH_PATHS.home;
  protected readonly login = AUTH_SCREENS.login;
  protected readonly signedIn = computed(() => this.auth.isAuthenticated());
}
