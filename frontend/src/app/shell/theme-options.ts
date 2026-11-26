import type { ThemePreference } from '../shared/theme/theme';

export interface ThemeOption {
  readonly value: ThemePreference;
  readonly label: string;
}

/** The colour scheme choices, in menu order. */
export const THEME_OPTIONS: readonly ThemeOption[] = [
  { value: 'system', label: $localize`:@@shell.theme.system:Match system` },
  { value: 'light', label: $localize`:@@shell.theme.light:Light` },
  { value: 'dark', label: $localize`:@@shell.theme.dark:Dark` },
];

export function isThemePreference(value: string | undefined): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

/** Visible name of a preference, such as "Match system". */
export function themeLabel(preference: ThemePreference): string {
  return THEME_OPTIONS.find((option) => option.value === preference)?.label ?? '';
}

/** Accessible name of the guest theme button, such as "Theme: Dark". */
export function themeTriggerLabel(preference: ThemePreference): string {
  return $localize`:@@shell.theme.trigger:Theme: ${themeLabel(preference)}:THEME:`;
}
