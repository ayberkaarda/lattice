import { Component, computed, effect, inject, LOCALE_ID, signal, untracked } from '@angular/core';
import { FormField as SignalField, form, required, submit } from '@angular/forms/signals';
import { RouterLink } from '@angular/router';

import { AuthStore } from '../../../core/auth/auth.store';
import { uniqueId } from '../../../shared/id';
import { Avatar, Button, FORM_FIELD_IMPORTS, ToastService } from '../../../shared/ui';
import { describeFailure, type Failure, serverFieldErrors } from '../auth-errors';
import { focusFirstInvalid, visibleError } from '../auth-forms';
import { AUTH_SCREENS } from '../auth-paths';
import {
  displayNameRules,
  newPasswordRules,
  PASSWORD_MIN_LENGTH,
  PASSWORD_POLICY_MESSAGE,
} from '../auth-rules';
import { FormAlert } from '../ui/form-alert';
import { PasswordToggle } from '../ui/password-toggle';

/** Profile basics (display name, email status) and password change for the signed-in user. */
@Component({
  selector: 'app-account-page',
  imports: [
    Avatar,
    Button,
    FormAlert,
    PasswordToggle,
    RouterLink,
    SignalField,
    ...FORM_FIELD_IMPORTS,
  ],
  templateUrl: './account-page.html',
  styleUrls: ['../auth-form.css', './account-page.css'],
})
export class AccountPage {
  protected readonly auth = inject(AuthStore);
  private readonly toasts = inject(ToastService);
  private readonly locale = inject(LOCALE_ID);

  protected readonly screens = AUTH_SCREENS;
  protected readonly profileFailure = signal<Failure | null>(null);
  protected readonly passwordFailure = signal<Failure | null>(null);
  protected readonly showCurrent = signal(false);
  protected readonly showNew = signal(false);
  protected readonly currentId = uniqueId('account-current-password');
  protected readonly newId = uniqueId('account-new-password');
  protected readonly newPasswordHint = $localize`:@@account.password.hint:At least ${PASSWORD_MIN_LENGTH}:MIN: characters.`;

  private readonly profileModel = signal({ displayName: this.auth.user()?.display_name ?? '' });
  protected readonly profileForm = form(this.profileModel, (path) => {
    displayNameRules(path.displayName);
  });
  protected readonly profileChanged = computed(
    () => this.profileModel().displayName.trim() !== (this.auth.user()?.display_name ?? ''),
  );

  private readonly passwordModel = signal({ currentPassword: '', newPassword: '' });
  protected readonly passwordForm = form(this.passwordModel, (path) => {
    required(path.currentPassword, {
      message: $localize`:@@account.password.currentRequired:Enter your current password.`,
    });
    newPasswordRules(path.newPassword);
  });

  protected readonly visibleError = visibleError;

  constructor() {
    // Another tab may sign in as someone else while this page is open: start over with the
    // current account's data rather than showing (or saving) the previous one's.
    let shownFor = this.auth.user()?.id ?? null;
    effect(() => {
      const user = this.auth.user();
      if (user === null || user.id === shownFor) {
        return;
      }
      shownFor = user.id;
      untracked(() => {
        this.profileForm().reset({ displayName: user.display_name });
        this.passwordForm().reset({ currentPassword: '', newPassword: '' });
        this.profileFailure.set(null);
        this.passwordFailure.set(null);
      });
    });
  }

  protected async saveProfile(event: Event): Promise<void> {
    event.preventDefault();
    const fields = this.profileForm;
    const done = await submit(fields, async () => {
      this.profileFailure.set(null);
      const displayName = this.profileModel().displayName.trim();
      try {
        await this.auth.updateProfile({ display_name: displayName });
      } catch (caught: unknown) {
        const errors = serverFieldErrors(caught, {
          display_name: {
            fieldTree: fields.displayName,
            message: $localize`:@@account.profile.nameRejected:This name cannot be used. Try a different one.`,
          },
        });
        if (errors.length === 0) {
          this.profileFailure.set(describeFailure(caught, this.locale));
        }
        return errors;
      }
      this.profileForm().reset({ displayName });
      this.toasts.show({
        tone: 'success',
        message: $localize`:@@account.profile.saved:Your profile was saved.`,
      });
      return undefined;
    });
    if (!done) {
      focusFirstInvalid([fields.displayName]);
    }
  }

  protected async changePassword(event: Event): Promise<void> {
    event.preventDefault();
    const fields = this.passwordForm;
    const done = await submit(fields, async () => {
      this.passwordFailure.set(null);
      const { currentPassword, newPassword } = this.passwordModel();
      try {
        await this.auth.changePassword({
          current_password: currentPassword,
          new_password: newPassword,
        });
      } catch (caught: unknown) {
        const errors = serverFieldErrors(caught, {
          current_password: {
            fieldTree: fields.currentPassword,
            message: $localize`:@@account.password.currentWrong:Your current password is not correct.`,
          },
          new_password: { fieldTree: fields.newPassword, message: PASSWORD_POLICY_MESSAGE },
        });
        if (errors.length === 0) {
          this.passwordFailure.set(describeFailure(caught, this.locale));
        }
        return errors;
      }
      this.passwordForm().reset({ currentPassword: '', newPassword: '' });
      this.showCurrent.set(false);
      this.showNew.set(false);
      this.toasts.show({
        tone: 'success',
        message: $localize`:@@account.password.changed:Your password was changed. Other devices were signed out.`,
      });
      return undefined;
    });
    if (!done) {
      focusFirstInvalid([fields.currentPassword, fields.newPassword]);
    }
  }
}
