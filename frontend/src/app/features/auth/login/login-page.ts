import { Component, computed, inject, input, LOCALE_ID, signal } from '@angular/core';
import { FormField as SignalField, form, required, submit } from '@angular/forms/signals';
import { Router, RouterLink } from '@angular/router';

import { safeReturnUrl } from '../../../core/auth/auth-routes';
import { uniqueId } from '../../../shared/id';
import { AuthStore } from '../../../core/auth/auth.store';
import { Button, FORM_FIELD_IMPORTS } from '../../../shared/ui';
import { describeFailure, type Failure } from '../auth-errors';
import { focusFirstInvalid, visibleError } from '../auth-forms';
import { AUTH_SCREENS, returnUrlQuery } from '../auth-paths';
import { emailRules } from '../auth-rules';
import { AuthCard } from '../ui/auth-card';
import { FormAlert } from '../ui/form-alert';
import { PasswordToggle } from '../ui/password-toggle';

/** Sign-in form. After signing in it opens the page in `?returnUrl=`, or the workspace list. */
@Component({
  selector: 'app-login-page',
  imports: [
    AuthCard,
    Button,
    FormAlert,
    PasswordToggle,
    RouterLink,
    SignalField,
    ...FORM_FIELD_IMPORTS,
  ],
  templateUrl: './login-page.html',
  styleUrl: '../auth-form.css',
})
export class LoginPage {
  private readonly auth = inject(AuthStore);
  private readonly router = inject(Router);
  private readonly locale = inject(LOCALE_ID);

  /** Page to open after signing in (query parameter). */
  readonly returnUrl = input<string>();

  protected readonly screens = AUTH_SCREENS;
  protected readonly returnQuery = computed(() => returnUrlQuery(this.returnUrl()));
  protected readonly failure = signal<Failure | null>(null);
  protected readonly showPassword = signal(false);
  protected readonly passwordId = uniqueId('login-password');

  private readonly model = signal({ email: '', password: '' });
  protected readonly loginForm = form(this.model, (path) => {
    emailRules(path.email);
    required(path.password, {
      message: $localize`:@@auth.login.passwordRequired:Enter your password.`,
    });
  });

  protected readonly visibleError = visibleError;

  protected async onSubmit(event: Event): Promise<void> {
    event.preventDefault();
    const done = await submit(this.loginForm, async () => {
      this.failure.set(null);
      const { email, password } = this.model();
      try {
        await this.auth.login({ email: email.trim(), password });
      } catch (caught: unknown) {
        this.failure.set(describeFailure(caught, this.locale));
        return;
      }
      await this.router.navigateByUrl(safeReturnUrl(this.returnUrl()));
    });
    if (!done) {
      focusFirstInvalid([this.loginForm.email, this.loginForm.password]);
    }
  }
}
