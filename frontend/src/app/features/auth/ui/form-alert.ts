import { Component, computed, input } from '@angular/core';

import { Icon } from '../../../shared/ui';

export type FormAlertTone = 'error' | 'success' | 'info';

/**
 * A message about the whole form or page. Errors are an assertive `alert` and info notes a
 * polite `status`, both announced when they appear. Success messages carry no live role of
 * their own: place them inside a persistent `aria-live` region, or move focus to their view.
 */
@Component({
  selector: 'app-form-alert',
  imports: [Icon],
  template: `
    <app-icon class="icon" [name]="icon()" />
    <div class="body"><ng-content /></div>
  `,
  styleUrl: './form-alert.css',
  host: {
    '[attr.role]': 'role()',
    '[attr.data-tone]': 'tone()',
  },
})
export class FormAlert {
  readonly tone = input<FormAlertTone>('error');

  protected readonly role = computed(() => {
    switch (this.tone()) {
      case 'error':
        return 'alert';
      case 'info':
        return 'status';
      case 'success':
        return null;
    }
  });

  protected readonly icon = computed(() => (this.tone() === 'success' ? 'check-circle' : 'alert'));
}
