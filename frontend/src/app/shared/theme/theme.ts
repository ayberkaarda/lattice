import { DOCUMENT } from '@angular/common';
import { computed, DestroyRef, effect, inject, Injectable, signal } from '@angular/core';

/** The user's colour scheme choice; `system` follows the operating system. */
export type ThemePreference = 'system' | 'light' | 'dark';

/** The colour scheme actually in effect. */
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'lattice.theme';

const DARK_QUERY = '(prefers-color-scheme: dark)';

function isPreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

/**
 * Owns the application colour scheme. A pinned choice is written to `data-theme` on the root
 * element, which tokens.css turns into `color-scheme`; `system` removes the attribute.
 * The choice is a local display preference, so it lives in localStorage.
 */
@Injectable({ providedIn: 'root' })
export class ThemeService {
  private readonly document = inject(DOCUMENT);
  private readonly window = this.document.defaultView;
  private readonly systemDark = signal(false);

  /** The stored preference. */
  readonly preference = signal<ThemePreference>(this.readStored());

  /** The scheme in effect after resolving `system`. */
  readonly resolved = computed<ResolvedTheme>(() => {
    const preference = this.preference();
    if (preference !== 'system') {
      return preference;
    }
    return this.systemDark() ? 'dark' : 'light';
  });

  constructor() {
    this.watchSystemScheme();
    effect(() => {
      const preference = this.preference();
      const root = this.document.documentElement;
      if (preference === 'system') {
        root.removeAttribute('data-theme');
      } else {
        root.setAttribute('data-theme', preference);
      }
    });
  }

  /** Changes and persists the preference. */
  setPreference(preference: ThemePreference): void {
    this.preference.set(preference);
    try {
      if (preference === 'system') {
        this.window?.localStorage.removeItem(THEME_STORAGE_KEY);
      } else {
        this.window?.localStorage.setItem(THEME_STORAGE_KEY, preference);
      }
    } catch {
      // Storage can be unavailable (privacy mode); the choice still applies to this session.
    }
  }

  private readStored(): ThemePreference {
    try {
      const stored = this.window?.localStorage.getItem(THEME_STORAGE_KEY);
      return isPreference(stored) ? stored : 'system';
    } catch {
      return 'system';
    }
  }

  private watchSystemScheme(): void {
    if (typeof this.window?.matchMedia !== 'function') {
      return;
    }
    const query = this.window.matchMedia(DARK_QUERY);
    this.systemDark.set(query.matches);
    const listener = (event: MediaQueryListEvent): void => {
      this.systemDark.set(event.matches);
    };
    query.addEventListener('change', listener);
    inject(DestroyRef).onDestroy(() => {
      query.removeEventListener('change', listener);
    });
  }
}
