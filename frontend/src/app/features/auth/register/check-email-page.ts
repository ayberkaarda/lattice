import { Location } from '@angular/common';
import { Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import { Button } from '../../../shared/ui';
import { AUTH_SCREENS, returnUrlQuery } from '../auth-paths';
import { AuthCard } from '../ui/auth-card';
import { FormAlert } from '../ui/form-alert';

/** Navigation state the registration page hands to this page. */
export interface CheckEmailState {
  readonly email: string;
}

function emailFromState(state: unknown): string | null {
  if (typeof state !== 'object' || state === null || !('email' in state)) {
    return null;
  }
  const email: unknown = state.email;
  return typeof email === 'string' && email.length > 0 ? email : null;
}

/**
 * Shown after registering. The wording holds whether the address was new or already had an
 * account (the server then mails sign-in help instead), so it reveals nothing about accounts.
 */
@Component({
  selector: 'app-check-email-page',
  imports: [AuthCard, Button, FormAlert, RouterLink],
  template: `
    <app-auth-card i18n-heading="@@auth.checkEmail.heading" heading="Check your inbox">
      <div authCardLead class="note-stack">
        @if (email; as address) {
          <p i18n="@@auth.checkEmail.leadWithEmail">
            We sent a message to <span class="email">{{ address }}</span>. Open the link in it
            within 24 hours to confirm your address.
          </p>
        } @else {
          <p i18n="@@auth.checkEmail.lead">
            We sent you a message. Open the link in it within 24 hours to confirm your address.
          </p>
        }
        <p i18n="@@auth.checkEmail.existing">
          If this address already has an account, the message explains how to sign in instead.
        </p>
      </div>
      <a
        appButton
        size="lg"
        class="submit"
        [routerLink]="screens.login"
        [queryParams]="returnQuery()"
        i18n="@@auth.checkEmail.signIn"
        >Go to sign in</a
      >
      @if (hasReturnUrl()) {
        <app-form-alert tone="info" i18n="@@auth.checkEmail.keepTab"
          >Keep this tab open. Once you have confirmed your address, come back here and sign in to
          continue where you left off.</app-form-alert
        >
      }
      <p class="note" i18n="@@auth.checkEmail.missing">
        Nothing arrived after a few minutes? Check your spam folder. After signing in you can ask
        for a new link.
      </p>
    </app-auth-card>
  `,
  styleUrls: ['../auth-form.css', './check-email-page.css'],
})
export class CheckEmailPage {
  /** Page to open after the first sign-in (query parameter). */
  readonly returnUrl = input<string>();

  protected readonly screens = AUTH_SCREENS;
  protected readonly email = emailFromState(inject(Location).getState());
  protected readonly returnQuery = computed(() => returnUrlQuery(this.returnUrl()));
  /** Signing in from this tab continues to the page the visitor started from (e.g. an invitation). */
  protected readonly hasReturnUrl = computed(() => Object.keys(this.returnQuery()).length > 0);
}
