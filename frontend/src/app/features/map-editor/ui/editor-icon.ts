import { Component, computed, input } from '@angular/core';

/** Stroke glyphs of the editor chrome on a 16x16 grid, drawn with currentColor. */
const GLYPHS = {
  radial:
    'M8 6.25a1.75 1.75 0 1 0 0 3.5a1.75 1.75 0 0 0 0-3.5zM8 1.75v2.5M8 11.75v2.5M1.75 8h2.5M11.75 8h2.5M3.6 3.6l1.75 1.75M10.65 10.65l1.75 1.75M12.4 3.6l-1.75 1.75M5.35 10.65 3.6 12.4',
  tree: 'M2.25 6.5h3v3h-3zM10.75 2.25h3v3h-3zM10.75 10.75h3v3h-3zM5.25 8h2.5M7.75 3.75v8.5M7.75 3.75h3M7.75 12.25h3',
  minus: 'M3.5 8h9',
  plus: 'M8 3.5v9M3.5 8h9',
  fit: 'M2.25 5.5V2.25H5.5M10.5 2.25h3.25V5.5M13.75 10.5v3.25H10.5M5.5 13.75H2.25V10.5M6 6h4v4H6z',
  swatch:
    'M8 1.75a6.25 6.25 0 0 0 0 12.5c.9 0 1.4-.6 1.4-1.3 0-.9-.75-1.2-.75-2 0-.7.55-1.2 1.3-1.2h1.55a2.75 2.75 0 0 0 2.75-2.75C14.25 4.2 11.45 1.75 8 1.75zM5 7.25h.01M6.75 4.75h.01M9.75 4.75h.01',
  offline:
    'M2.25 2.25l11.5 11.5M5.6 8.4a3.5 3.5 0 0 1 4.3-.45M3.2 6a7 7 0 0 1 2.3-1.5M10.75 4.6a7 7 0 0 1 2.05 1.4M8 11.9v.01',
  sync: 'M13.25 5.25A5.5 5.5 0 0 0 3 4.5M2.75 10.75A5.5 5.5 0 0 0 13 11.5M13.25 1.75v3.5h-3.5M2.75 14.25v-3.5h3.5',
  eye: 'M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8zM8 6.25a1.75 1.75 0 1 0 0 3.5a1.75 1.75 0 0 0 0-3.5z',
  check: 'M3.5 8.5l3 3 6-7',
  back: 'M12.5 8h-9M7.5 4L3.5 8l4 4',
  map: 'M4.5 8a1.75 1.75 0 1 0 0 .01M11.5 3.75a1.5 1.5 0 1 0 0 .01M11.5 12.25a1.5 1.5 0 1 0 0 .01M6.1 7.2l3.9-2.6M6.1 8.8l3.9 2.6',
  search: 'M7 2.75a4.25 4.25 0 1 0 0 8.5a4.25 4.25 0 0 0 0-8.5zM10.1 10.1l3.15 3.15',
  history: 'M2.5 8a5.5 5.5 0 1 0 1.6-3.9M2.25 2.5v2.75H5M8 5v3.25l2 1.25',
  download: 'M8 2.25v8M4.75 7.25 8 10.5l3.25-3.25M2.75 13.25h10.5',
  keyboard:
    'M1.75 4.25h12.5v7.5H1.75zM4.25 6.5h.01M6.75 6.5h.01M9.25 6.5h.01M11.75 6.5h.01M5 9.25h6',
} as const;

export type EditorIconName = keyof typeof GLYPHS;

/** Decorative line icon for the editor chrome; label the control that holds it. */
@Component({
  selector: 'app-editor-icon',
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
      stroke-width: 1.5;
      stroke-linecap: round;
      stroke-linejoin: round;
    }

    :host([data-name='back']:dir(rtl)) svg {
      transform: scaleX(-1);
    }
  `,
  host: { '[attr.data-name]': 'name()' },
})
export class EditorIcon {
  readonly name = input.required<EditorIconName>();

  protected readonly path = computed(() => GLYPHS[this.name()]);
}
