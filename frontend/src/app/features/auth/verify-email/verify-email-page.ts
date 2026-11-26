import { NgTemplateOutlet } from '@angular/common';
import {
  afterNextRender,
  Component,
  computed,
  inject,
  Injector,
  LOCALE_ID,
  signal,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';

import { AUTH_PATHS } from '../../../core/auth/auth-routes';
import { AuthStore } from '../../../core/auth/auth.store';
import { Button } from '../../../shared/ui';
import { describeFailure, type Failure } from '../auth-errors';
import { AUTH_SCREENS } from '../auth-paths';
import { dropUrlFragment, readFragmentToken } from '../fragment-token';
import { AuthCard } from '../ui/auth-card';
import { FormAlert } from '../ui/form-alert';

/** What the page shows. */
export type VerifyView =
  'loading' | 'verifying' | 'verified' | 'failed' | 'pending' | 'confirmed' | 'signed-out';

type Verification = 'idle' | 'verifying' | 'verified' | Failure;
type Resend = 'idle' | 'sending' | 'sent' | Failure;
type Recheck = 'idle' | 'checking' | 'not-yet' | Failure;

/**
 * Email confirmation. Opened from the emailed link (`#token=…`) it confirms the address; opened
 * without a token it asks a signed-in, unconfirmed user to confirm and offers a new link.
 */
@Component({
  selector: 'app-verify-email-page',
  imports: [AuthCard, Button, FormAlert, NgTemplateOutlet, RouterLink],
  templateUrl: './verify-email-page.html',
  styleUrls: ['../auth-form.css', './verify-email-page.css'],
})
export class VerifyEmailPage {
  protected readonly auth = inject(AuthStore);
  private readonly locale = inject(LOCALE_ID);
  private readonly injector = inject(Injector);
  private readonly token = readFragmentToken(inject(ActivatedRoute).snapshot.fragment);
  private readonly card = viewChild.required(AuthCard);

  protected readonly screens = AUTH_SCREENS;
  protected readonly home = AUTH_PATHS.home;
  protected readonly verification = signal<Verification>('idle');
  protected readonly resend = signal<Resend>('idle');
  protected readonly recheck = signal<Recheck>('idle');

  protected readonly headings: Readonly<Record<VerifyView, string>> = {
    loading: $localize`:@@auth.verify.heading.pending:Confirm your email address`,
    verifying: $localize`:@@auth.verify.heading.verifying:Confirming your email address`,
    verified: $localize`:@@auth.verify.heading.verified:Email address confirmed`,
    failed: $localize`:@@auth.verify.heading.failed:We could not confirm your email address`,
    pending: $localize`:@@auth.verify.heading.pending:Confirm your email address`,
    confirmed: $localize`:@@auth.verify.heading.confirmed:Email address confirmed`,
    'signed-out': $localize`:@@auth.verify.heading.pending:Confirm your email address`,
  };

  protected readonly view = computed<VerifyView>(() => {
    const verification = this.verification();
    if (this.token !== null) {
      if (verification === 'idle' || verification === 'verifying') {
        return 'verifying';
      }
      return verification === 'verified' ? 'verified' : 'failed';
    }
    if (this.auth.status() === 'restoring') {
      return 'loading';
    }
    if (!this.auth.isAuthenticated()) {
      return 'signed-out';
    }
    return this.auth.isVerified() ? 'confirmed' : 'pending';
  });

  protected readonly failure = computed(() => {
    const verification = this.verification();
    return typeof verification === 'object' ? verification : null;
  });

  protected readonly recheckFailure = computed(() => {
    const recheck = this.recheck();
    return typeof recheck === 'object' ? recheck : null;
  });

  protected readonly resendFailure = computed(() => {
    const resend = this.resend();
    return typeof resend === 'object' ? resend : null;
  });

  constructor() {
    if (this.token !== null) {
      dropUrlFragment();
      void this.verify();
    }
  }

  /** Sends the token from the link; also used by "Try again" after a transient failure. */
  protected async verify(): Promise<void> {
    if (this.token === null || this.verification() === 'verifying') {
      return;
    }
    const retry = this.verification() !== 'idle';
    this.verification.set('verifying');
    await this.auth.whenRestored();
    try {
      await this.auth.verifyEmail(this.token);
      this.verification.set('verified');
    } catch (caught: unknown) {
      this.verification.set(
        describeFailure(caught, this.locale, {
          INVALID_TOKEN: $localize`:@@auth.verify.invalidToken:This confirmation link is invalid, has expired or was already used.`,
        }),
      );
    }
    if (retry || this.verification() === 'verified') {
      this.focusHeading();
    }
  }

  protected async sendNewLink(): Promise<void> {
    if (this.resend() === 'sending') {
      return;
    }
    this.resend.set('sending');
    try {
      await this.auth.resendVerification();
      this.resend.set('sent');
    } catch (caught: unknown) {
      this.resend.set(describeFailure(caught, this.locale));
    }
  }

  /**
   * Fetches the profile again, for an address confirmed on another device (other tabs of this
   * browser are told directly). Once confirmed, the page switches to the confirmed view.
   */
  protected async checkAgain(): Promise<void> {
    if (this.recheck() === 'checking') {
      return;
    }
    this.recheck.set('checking');
    try {
      const user = await this.auth.reloadProfile();
      if (user?.is_email_verified === true) {
        this.recheck.set('idle');
        this.focusHeading();
      } else {
        this.recheck.set('not-yet');
      }
    } catch (caught: unknown) {
      this.recheck.set(describeFailure(caught, this.locale));
    }
  }

  protected async signOut(): Promise<void> {
    try {
      await this.auth.logout();
    } catch {
      // The local session has ended anyway; the app returns to the sign-in page.
    }
  }

  private focusHeading(): void {
    afterNextRender(
      () => {
        this.card().focusHeading();
      },
      { injector: this.injector },
    );
  }
}
