import {
  booleanAttribute,
  Component,
  computed,
  contentChild,
  forwardRef,
  input,
  ViewEncapsulation,
} from '@angular/core';

import { uniqueId } from '../../id';
import { Icon } from '../icon/icon';
import { FORM_FIELD, type FormFieldContext } from './form-field-context';
import { InputControl } from './input';

/**
 * Label, optional hint, control and error text for one form control.
 *
 * ```html
 * <app-form-field label="Email" hint="We send a sign-in link." [error]="emailError()">
 *   <input appInput type="email" autocomplete="email" />
 * </app-form-field>
 * ```
 *
 * A non-empty `error` marks the control invalid and links the message through
 * aria-describedby; the error line is a polite live region so changes are announced.
 */
@Component({
  selector: 'app-form-field',
  imports: [Icon],
  templateUrl: './form-field.html',
  styleUrl: './form-field.css',
  // Label, hint and error classes are global and lt-prefixed; the control itself is styled by
  // styles/controls.css so it also works outside a field.
  encapsulation: ViewEncapsulation.None,
  providers: [{ provide: FORM_FIELD, useExisting: forwardRef(() => FormField) }],
  host: {
    class: 'lt-field',
    '[attr.data-invalid]': 'invalid() ? "" : null',
  },
})
export class FormField implements FormFieldContext {
  readonly label = input.required<string>();
  readonly hint = input<string | null>(null);
  readonly error = input<string | null | undefined>(null);
  /** Shows an "optional" marker next to the label. */
  readonly optional = input(false, { transform: booleanAttribute });

  private readonly control = contentChild(InputControl);

  protected readonly hintId = uniqueId('lt-field-hint');
  protected readonly errorId = uniqueId('lt-field-error');

  protected readonly controlId = computed(() => this.control()?.controlId() ?? null);

  readonly invalid = computed(() => Boolean(this.error()));

  readonly describedBy = computed(() => {
    const ids: string[] = [];
    if (this.hint()) {
      ids.push(this.hintId);
    }
    if (this.invalid()) {
      ids.push(this.errorId);
    }
    return ids.length > 0 ? ids.join(' ') : null;
  });
}
