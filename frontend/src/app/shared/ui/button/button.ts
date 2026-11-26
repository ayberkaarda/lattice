import {
  booleanAttribute,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  input,
} from '@angular/core';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

/**
 * Styled native button or link. Attaches to the element itself so native semantics, form
 * submission and keyboard behaviour stay intact.
 *
 * `loading` keeps the control focusable (aria-disabled + aria-busy) instead of disabling it,
 * so keyboard focus is not lost while work is in flight.
 */
@Component({
  // eslint-disable-next-line @angular-eslint/component-selector -- must sit on the native element.
  selector: 'button[appButton], a[appButton]',
  template: `
    @if (loading()) {
      <span class="spinner" aria-hidden="true"></span>
    }
    <ng-content />
  `,
  styleUrl: './button.css',
  host: {
    class: 'lt-button',
    '[attr.data-variant]': 'variant()',
    '[attr.data-size]': 'size()',
    '[attr.data-icon-only]': 'iconOnly() ? "" : null',
    '[attr.data-disabled]': 'inactive() ? "" : null',
    '[attr.disabled]': 'isButton && disabled() ? "" : null',
    '[attr.aria-disabled]': 'ariaDisabled()',
    '[attr.aria-busy]': 'loading() ? "true" : null',
  },
})
export class Button {
  private readonly element =
    inject<ElementRef<HTMLButtonElement | HTMLAnchorElement>>(ElementRef).nativeElement;

  protected readonly isButton = this.element instanceof HTMLButtonElement;

  readonly variant = input<ButtonVariant>('secondary');
  readonly size = input<ButtonSize>('md');
  /** Square button for a single icon; give it an aria-label. */
  readonly iconOnly = input(false, { transform: booleanAttribute });
  readonly disabled = input(false, { transform: booleanAttribute });
  readonly loading = input(false, { transform: booleanAttribute });

  protected readonly inactive = computed(() => this.disabled() || this.loading());

  protected readonly ariaDisabled = computed(() => {
    if (this.loading()) {
      return 'true';
    }
    return !this.isButton && this.disabled() ? 'true' : null;
  });

  constructor() {
    if (this.element instanceof HTMLButtonElement && !this.element.hasAttribute('type')) {
      this.element.setAttribute('type', 'button');
    }
    // A capture listener on the element itself runs before the consumer's (click) handlers,
    // so a loading button or a disabled link never triggers its action.
    const guard = (event: Event): void => {
      if (this.inactive()) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    this.element.addEventListener('click', guard, { capture: true });
    inject(DestroyRef).onDestroy(() => {
      this.element.removeEventListener('click', guard, { capture: true });
    });
  }
}
