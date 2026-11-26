import { Component, input, model } from '@angular/core';

import { Tooltip } from '../../../shared/ui';

/**
 * Toggle button that reveals or hides the password in the field it controls. Its name stays
 * "Show password" and `aria-pressed` reports the state, as the toggle-button pattern requires.
 */
@Component({
  selector: 'app-password-toggle',
  imports: [Tooltip],
  template: `
    <button
      type="button"
      class="toggle"
      [attr.aria-label]="label"
      [attr.aria-pressed]="visible()"
      [attr.aria-controls]="controls()"
      [appTooltip]="label"
      (click)="visible.set(!visible())"
    >
      <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path d="M1.75 8s2.3-4.25 6.25-4.25S14.25 8 14.25 8 11.95 12.25 8 12.25 1.75 8 1.75 8z" />
        <circle cx="8" cy="8" r="1.9" />
        @if (visible()) {
          <path d="M2.75 2.75l10.5 10.5" />
        }
      </svg>
    </button>
  `,
  styleUrl: './password-toggle.css',
})
export class PasswordToggle {
  /** Whether the password is shown as plain text. */
  readonly visible = model(false);
  /** Id of the input the button controls. */
  readonly controls = input<string | null>(null);

  protected readonly label = $localize`:@@auth.password.show:Show password`;
}
