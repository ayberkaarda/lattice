import type { Settings, Style } from '../../../core/ws/generated/messages';
import { type Category, CATEGORY_NAMES } from '../../../shared/ui';

/**
 * Allowlists for values that reach SVG attributes (spec 5.4). Style and settings come from
 * other users through the server; nothing is bound unless it passes these checks.
 */

export type NodeIcon = NonNullable<Style['icon']>;
export type MapTheme = NonNullable<Settings['theme']>;
export type LayoutKind = NonNullable<Settings['layout']>;

const COLOR = /^#[0-9a-f]{6}$/iu;

/** Stroke glyphs on a 16x16 grid for the node icon enum. */
export const NODE_ICON_PATHS: Readonly<Record<NodeIcon, string>> = {
  star: 'M8 1.9l1.85 3.85 4.2.55-3.07 2.92.78 4.18L8 11.38 4.24 13.4l.78-4.18L1.95 6.3l4.2-.55z',
  flag: 'M3.5 14.25V2.25M3.5 2.75h8.25l-1.75 3 1.75 3H3.5',
  check: 'M3.25 8.5l3 3 6.5-7',
  alert: 'M8 2l6.25 11H1.75zM8 6.5v3M8 11.6v.01',
  question:
    'M5.9 6.1a2.15 2.15 0 1 1 3.1 1.95c-.65.3-1 .85-1 1.55v.4M8 12.1v.01M8 1.75a6.25 6.25 0 1 0 0 12.5a6.25 6.25 0 1 0 0-12.5z',
  idea: 'M6 12.25h4M6.5 14.25h3M8 1.75a4.25 4.25 0 0 0-2.5 7.7c.45.35.75.9.75 1.5v.3h3.5v-.3c0-.6.3-1.15.75-1.5A4.25 4.25 0 0 0 8 1.75z',
  heart: 'M8 13.5S2 10 2 5.9A2.9 2.9 0 0 1 8 4.6a2.9 2.9 0 0 1 6 1.3C14 10 8 13.5 8 13.5z',
  bookmark: 'M4 2.25h8v11.5l-4-2.75-4 2.75z',
  clock: 'M8 4.75V8l2.25 1.5M8 1.75a6.25 6.25 0 1 0 0 12.5a6.25 6.25 0 1 0 0-12.5z',
  user: 'M8 8.25a2.75 2.75 0 1 0 0-5.5a2.75 2.75 0 0 0 0 5.5zM2.75 14c.4-2.6 2.6-4.25 5.25-4.25s4.85 1.65 5.25 4.25',
  link: 'M6.75 9.25a2.6 2.6 0 0 0 3.7 0l2.1-2.1a2.6 2.6 0 0 0-3.7-3.7l-.6.6M9.25 6.75a2.6 2.6 0 0 0-3.7 0l-2.1 2.1a2.6 2.6 0 0 0 3.7 3.7l.6-.6',
  lock: 'M3.75 7.25h8.5v6.5h-8.5zM5.5 7.25V5a2.5 2.5 0 0 1 5 0v2.25',
};

const ICONS = new Set<string>(Object.keys(NODE_ICON_PATHS));
const THEMES = new Set<string>(CATEGORY_NAMES);
const LAYOUTS = new Set<string>(['radial', 'horizontal']);

/** The colour as lower-case `#rrggbb`, or null when it is not exactly that form. */
export function safeColor(value: unknown): string | null {
  return typeof value === 'string' && COLOR.test(value) ? value.toLowerCase() : null;
}

/** The icon when it is one of the contract's names, otherwise null. */
export function safeIcon(value: unknown): NodeIcon | null {
  return typeof value === 'string' && ICONS.has(value) ? (value as NodeIcon) : null;
}

/** The map theme when it names a palette hue, otherwise null (the app accent). */
export function safeTheme(value: unknown): MapTheme | null {
  return typeof value === 'string' && THEMES.has(value) ? (value as MapTheme) : null;
}

/**
 * The layout setting. Missing or unknown values use the tree layout, which keeps labels legible
 * at the zoom a whole map fits in.
 */
export function safeLayout(value: unknown): LayoutKind {
  return typeof value === 'string' && LAYOUTS.has(value) ? (value as LayoutKind) : 'horizontal';
}

/** Palette number (`--color-cat-N`) of a theme, or null for the default accent. */
export function themeCategory(theme: MapTheme | null): Category | null {
  if (theme === null) {
    return null;
  }
  return (CATEGORY_NAMES.indexOf(theme) + 1) as Category;
}
