import { computed, Directive, inject, input } from '@angular/core';

import { uniqueId } from '../../id';
import { FORM_FIELD, type FormFieldContext } from './form-field-context';

/**
 * Styled text control (`input`, `textarea` or `select`). Inside `app-form-field` it receives
 * its id, description and invalid state from the field so the label, hint and error are
 * announced together.
 */
@Directive({
  selector: 'input[appInput], textarea[appInput], select[appInput]',
  host: {
    class: 'lt-input',
    '[id]': 'controlId()',
    '[attr.aria-describedby]': 'describedBy()',
    '[attr.aria-invalid]': 'invalid() ? "true" : null',
  },
})
export class InputControl {
  private readonly field: FormFieldContext | null = inject(FORM_FIELD, { optional: true });
  private readonly generatedId = uniqueId('lt-control');

  /** Explicit id; one is generated when omitted. */
  readonly id = input<string | undefined>(undefined);

  readonly controlId = computed(() => this.id() ?? this.generatedId);

  protected readonly describedBy = computed(() => this.field?.describedBy() ?? null);

  protected readonly invalid = computed(() => this.field?.invalid() ?? false);
}
