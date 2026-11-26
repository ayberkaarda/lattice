import { Component, computed, input } from '@angular/core';

/** Stroke paths on a 16×16 grid, drawn with currentColor. */
const GLYPHS = {
  close: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
  alert: 'M8 4.9v3.6M8 11.1v.01M8 1.75a6.25 6.25 0 1 0 0 12.5a6.25 6.25 0 1 0 0-12.5z',
  check: 'M3.5 8.5l3 3 6-7',
  'chevron-right': 'M6 3.5l4.5 4.5L6 12.5',
  'chevron-down': 'M3.5 6L8 10.5 12.5 6',
  more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
  plus: 'M8 3.5v9M3.5 8h9',
  back: 'M12.5 8h-9M7.5 4L3.5 8l4 4',
  mail: 'M2.75 4.25h10.5v7.5H2.75zM3 4.5l5 4 5-4',
  'check-circle': 'M5.25 8.25l1.9 1.9 3.6-4M8 1.75a6.25 6.25 0 1 0 0 12.5a6.25 6.25 0 1 0 0-12.5z',
} as const;

export type IconName = keyof typeof GLYPHS;

/** Decorative line icon that inherits the text colour; give the control its own label. */
@Component({
  selector: 'app-icon',
  template: `
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path [attr.d]="path()" />
    </svg>
  `,
  styles: `
    :host {
      display: inline-flex;
      flex: none;
      inline-size: 1rem;
      block-size: 1rem;
    }

    svg {
      inline-size: 100%;
      block-size: 100%;
      fill: none;
      stroke: currentColor;
      stroke-width: 1.6;
      stroke-linecap: round;
      stroke-linejoin: round;
    }

    /* Direction-bound glyphs mirror in right-to-left text. */
    :host([data-name='back']:dir(rtl)) svg {
      transform: scaleX(-1);
    }

    :host([data-name='more']) svg {
      stroke-width: 2.4;
    }
  `,
  host: { '[attr.data-name]': 'name()' },
})
export class Icon {
  readonly name = input.required<IconName>();

  protected readonly path = computed(() => GLYPHS[this.name()]);
}
