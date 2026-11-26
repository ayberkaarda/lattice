import {
  afterNextRender,
  Component,
  inject,
  Injector,
  LOCALE_ID,
  signal,
  viewChild,
} from '@angular/core';
import { FormField as SignalField, form, submit } from '@angular/forms/signals';
import { RouterLink } from '@angular/router';

import { AuthStore } from '../../../core/auth/auth.store';
import { Button, FORM_FIELD_IMPORTS } from '../../../shared/ui';
import { describeFailure, type Failure } from '../auth-errors';
import { focusFirstInvalid, visibleError } from '../auth-forms';
import { AUTH_SCREENS } from '../auth-paths';
import { emailRules } from '../auth-rules';
import { AuthCard } from '../ui/auth-card';
import { FormAlert } from '../ui/form-alert';

/**
 * Asks for a password reset link. The confirmation reads the same whether or not the address
 * has an account, matching the server's uniform answer.
 */
@Component({
  selector: 'app-forgot-password-page',
  imports: [AuthCard, Button, FormAlert, RouterLink, SignalField, ...FORM_FIELD_IMPORTS],
  templateUrl: './forgot-password-page.html',
  styleUrl: '../auth-form.css',
})
export class ForgotPasswordPage {
  private readonly auth = inject(AuthStore);
  private readonly locale = inject(LOCALE_ID);
  private readonly injector = inject(Injector);
  private readonly card = viewChild.required(AuthCard);

  protected readonly screens = AUTH_SCREENS;
  protected readonly failure = signal<Failure | null>(null);
  /** The address the link was requested for, once the request went through. */
  protected readonly sentTo = signal<string | null>(null);

  private readonly model = signal({ email: '' });
  protected readonly requestForm = form(this.model, (path) => {
    emailRules(path.email);
  });

  protected readonly visibleError = visibleError;

  protected async onSubmit(event: Event): Promise<void> {
    event.preventDefault();
    const done = await submit(this.requestForm, async () => {
      this.failure.set(null);
      const email = this.model().email.trim();
      try {
        await this.auth.requestPasswordReset({ email });
      } catch (caught: unknown) {
        this.failure.set(describeFailure(caught, this.locale));
        return;
      }
      this.sentTo.set(email);
      afterNextRender(
        () => {
          this.card().focusHeading();
        },
        { injector: this.injector },
      );
    });
    if (!done) {
      focusFirstInvalid([this.requestForm.email]);
    }
  }
}
