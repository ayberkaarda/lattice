import { Component, type ElementRef, input, viewChild } from '@angular/core';

import { uniqueId } from '../../../shared/id';

/**
 * Centred panel shared by the sign-in, registration and recovery screens: a page heading, an
 * optional lead paragraph, the body and an optional footer below the panel.
 *
 * ```html
 * <app-auth-card heading="Sign in" lead="Welcome back.">
 *   <form>…</form>
 *   <p authCardFooter>New here? <a routerLink="/auth/register">Create an account</a></p>
 * </app-auth-card>
 * ```
 */
@Component({
  selector: 'app-auth-card',
  template: `
    <section class="panel" [attr.aria-labelledby]="headingId">
      <header class="head">
        <h1 #title class="title" tabindex="-1" [id]="headingId">{{ heading() }}</h1>
        @if (lead()) {
          <p class="lead">{{ lead() }}</p>
        }
        <ng-content select="[authCardLead]" />
      </header>
      <ng-content />
    </section>
    <ng-content select="[authCardFooter]" />
  `,
  styleUrl: './auth-card.css',
  host: { class: 'auth-card' },
})
export class AuthCard {
  readonly heading = input.required<string>();
  readonly lead = input<string | null>(null);

  protected readonly headingId = uniqueId('auth-card-heading');

  private readonly headingElement = viewChild.required<ElementRef<HTMLElement>>('title');

  /** Moves focus to the heading, so a screen reader announces a changed view. */
  focusHeading(): void {
    this.headingElement().nativeElement.focus();
  }
}
