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
import { ActivatedRoute, RouterLink } from '@angular/router';

import { AuthStore } from '../../../core/auth/auth.store';
import { toApiError } from '../../../core/http/api-error';
import { uniqueId } from '../../../shared/id';
import { Button, FORM_FIELD_IMPORTS } from '../../../shared/ui';
import { describeFailure, type Failure, serverFieldErrors } from '../auth-errors';
import { focusFirstInvalid, visibleError } from '../auth-forms';
import { AUTH_SCREENS } from '../auth-paths';
import { newPasswordRules, PASSWORD_MIN_LENGTH, PASSWORD_POLICY_MESSAGE } from '../auth-rules';
import { dropUrlFragment, readFragmentToken } from '../fragment-token';
import { AuthCard } from '../ui/auth-card';
import { FormAlert } from '../ui/form-alert';
import { PasswordToggle } from '../ui/password-toggle';

/** Which view of the page is shown. */
export type ResetView = 'form' | 'done' | 'missing-token' | 'invalid-token';

/**
 * Sets a new password from the emailed link (`#token=…`). The server then ends every session
 * of the account, so the page finishes by sending the user to sign in.
 */
@Component({
  selector: 'app-reset-password-page',
  imports: [
    AuthCard,
    Button,
    FormAlert,
    PasswordToggle,
    RouterLink,
    SignalField,
    ...FORM_FIELD_IMPORTS,
  ],
  templateUrl: './reset-password-page.html',
  styleUrl: '../auth-form.css',
})
export class ResetPasswordPage {
  private readonly auth = inject(AuthStore);
  private readonly locale = inject(LOCALE_ID);
  private readonly injector = inject(Injector);
  private readonly token = readFragmentToken(inject(ActivatedRoute).snapshot.fragment);
  private readonly card = viewChild.required(AuthCard);

  protected readonly screens = AUTH_SCREENS;
  protected readonly view = signal<ResetView>(this.token === null ? 'missing-token' : 'form');
  protected readonly failure = signal<Failure | null>(null);
  protected readonly showPassword = signal(false);
  protected readonly passwordId = uniqueId('reset-password');
  protected readonly passwordHint = $localize`:@@auth.reset.passwordHint:At least ${PASSWORD_MIN_LENGTH}:MIN: characters, different from the one you forgot.`;

  private readonly model = signal({ password: '' });
  protected readonly resetForm = form(this.model, (path) => {
    newPasswordRules(path.password);
  });

  protected readonly visibleError = visibleError;

  constructor() {
    if (this.token !== null) {
      dropUrlFragment();
    }
  }

  protected async onSubmit(event: Event): Promise<void> {
    event.preventDefault();
    const token = this.token;
    if (token === null) {
      return;
    }
    const fields = this.resetForm;
    const done = await submit(fields, async () => {
      this.failure.set(null);
      try {
        await this.auth.confirmPasswordReset({ token, new_password: this.model().password });
      } catch (caught: unknown) {
        const error = toApiError(caught);
        if (error.reason === 'INVALID_TOKEN' || 'token' in error.fieldErrors) {
          this.showView('invalid-token');
          return undefined;
        }
        const errors = serverFieldErrors(error, {
          new_password: { fieldTree: fields.password, message: PASSWORD_POLICY_MESSAGE },
        });
        if (errors.length === 0) {
          this.failure.set(describeFailure(error, this.locale));
        }
        return errors;
      }
      this.showView('done');
      return undefined;
    });
    if (!done) {
      focusFirstInvalid([fields.password]);
    }
  }

  private showView(view: ResetView): void {
    this.view.set(view);
    afterNextRender(
      () => {
        this.card().focusHeading();
      },
      { injector: this.injector },
    );
  }
}
