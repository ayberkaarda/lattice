import { DOCUMENT } from '@angular/common';
import {
  afterNextRender,
  booleanAttribute,
  Component,
  computed,
  ElementRef,
  inject,
  input,
  viewChild,
} from '@angular/core';

import { ThemeService } from '../shared/theme/theme';
import { Button } from '../shared/ui/button/button';
import { MenuOption, MenuPanel, MenuTriggerFor } from '../shared/ui/menu/menu';
import { ThemeBadge } from './header-parts';
import { isThemePreference, THEME_OPTIONS, themeTriggerLabel } from './theme-options';

/** Theme switch for signed-out visitors. Loaded after the first render, like the account menu. */
@Component({
  selector: 'app-theme-menu',
  imports: [Button, MenuOption, MenuPanel, MenuTriggerFor, ThemeBadge],
  template: `
    <button
      #trigger
      appButton
      variant="ghost"
      class="theme-trigger"
      [appMenuTrigger]="themeMenu.menu"
      [attr.aria-label]="triggerLabel()"
    >
      <app-theme-badge />
    </button>
    <app-menu #themeMenu (itemSelected)="select($event)">
      @for (option of options; track option.value) {
        <div
          appMenuItem
          role="menuitemradio"
          [value]="option.value"
          [aria-checked]="theme.preference() === option.value"
        >
          {{ option.label }}
        </div>
      }
    </app-menu>
  `,
  styleUrl: './header-controls.css',
})
export class ThemeMenu {
  protected readonly theme = inject(ThemeService);

  /** Takes focus once shown, because its placeholder had it. */
  readonly claimFocus = input(false, { transform: booleanAttribute });

  protected readonly options = THEME_OPTIONS;
  protected readonly triggerLabel = computed(() => themeTriggerLabel(this.theme.preference()));

  private readonly trigger = viewChild.required<unknown, ElementRef<HTMLButtonElement>>('trigger', {
    read: ElementRef,
  });

  constructor() {
    const document = inject(DOCUMENT);
    afterNextRender(() => {
      if (this.claimFocus() && document.activeElement === document.body) {
        this.trigger().nativeElement.focus();
      }
    });
  }

  protected select(value: string | undefined): void {
    if (isThemePreference(value)) {
      this.theme.setPreference(value);
    }
  }
}
