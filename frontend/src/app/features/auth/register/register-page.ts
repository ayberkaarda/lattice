import { Component, computed, inject, input, LOCALE_ID, signal } from '@angular/core';
import { FormField as SignalField, form, submit } from '@angular/forms/signals';
import { Router, RouterLink } from '@angular/router';

import { AuthStore } from '../../../core/auth/auth.store';
import { uniqueId } from '../../../shared/id';
import { Button, FORM_FIELD_IMPORTS } from '../../../shared/ui';
import { describeFailure, type Failure, serverFieldErrors } from '../auth-errors';
import { focusFirstInvalid, visibleError } from '../auth-forms';
import { AUTH_SCREENS, returnUrlQuery } from '../auth-paths';
import {
  displayNameRules,
  emailRules,
  newPasswordRules,
  PASSWORD_MIN_LENGTH,
  PASSWORD_POLICY_MESSAGE,
} from '../auth-rules';
import { AuthCard } from '../ui/auth-card';
import { FormAlert } from '../ui/form-alert';
import { PasswordToggle } from '../ui/password-toggle';
import type { CheckEmailState } from './check-email-page';

/**
 * Account creation. The server answers the same way whether or not the address is taken, so
 * the page always continues to "check your email" and never reveals existing accounts.
 */
@Component({
  selector: 'app-register-page',
  imports: [
    AuthCard,
    Button,
    FormAlert,
    PasswordToggle,
    RouterLink,
    SignalField,
    ...FORM_FIELD_IMPORTS,
  ],
  templateUrl: './register-page.html',
  styleUrl: '../auth-form.css',
})
export class RegisterPage {
  private readonly auth = inject(AuthStore);
  private readonly router = inject(Router);
  private readonly locale = inject(LOCALE_ID);

  /** Page to open after the first sign-in (query parameter), passed on to the next screens. */
  readonly returnUrl = input<string>();

  protected readonly screens = AUTH_SCREENS;
  protected readonly returnQuery = computed(() => returnUrlQuery(this.returnUrl()));
  protected readonly failure = signal<Failure | null>(null);
  protected readonly showPassword = signal(false);
  protected readonly passwordId = uniqueId('register-password');
  protected readonly passwordHint = $localize`:@@auth.register.passwordHint:At least ${PASSWORD_MIN_LENGTH}:MIN: characters. A short sentence is easy to remember.`;

  private readonly model = signal({ displayName: '', email: '', password: '' });
  protected readonly registerForm = form(this.model, (path) => {
    displayNameRules(path.displayName);
    emailRules(path.email);
    newPasswordRules(path.password);
  });

  protected readonly visibleError = visibleError;

  protected async onSubmit(event: Event): Promise<void> {
    event.preventDefault();
    const fields = this.registerForm;
    const done = await submit(fields, async () => {
      this.failure.set(null);
      const { displayName, email, password } = this.model();
      try {
        await this.auth.register({
          display_name: displayName.trim(),
          email: email.trim(),
          password,
        });
      } catch (caught: unknown) {
        const errors = serverFieldErrors(caught, {
          display_name: {
            fieldTree: fields.displayName,
            message: $localize`:@@auth.register.nameRejected:This name cannot be used. Try a different one.`,
          },
          email: {
            fieldTree: fields.email,
            message: $localize`:@@auth.register.emailRejected:Check this email address and try again.`,
          },
          password: { fieldTree: fields.password, message: PASSWORD_POLICY_MESSAGE },
        });
        if (errors.length === 0) {
          this.failure.set(describeFailure(caught, this.locale));
        }
        return errors;
      }
      const state: CheckEmailState = { email: email.trim() };
      await this.router.navigate([AUTH_SCREENS.checkEmail], {
        queryParams: this.returnQuery(),
        state,
      });
      return undefined;
    });
    if (!done) {
      focusFirstInvalid([fields.displayName, fields.email, fields.password]);
    }
  }
}
