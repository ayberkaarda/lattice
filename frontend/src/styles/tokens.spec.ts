/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

type Theme = 'light' | 'dark';

interface Pair {
  readonly foreground: string;
  readonly background: string;
  readonly minimum: number;
}

const STYLES = resolve(process.cwd(), 'src/styles');
const css = readFileSync(resolve(STYLES, 'tokens.css'), 'utf8');

/** Every `--color-*: light-dark(#light, #dark)` declaration in tokens.css. */
function parseColourTokens(source: string): Map<string, Record<Theme, string>> {
  const tokens = new Map<string, Record<Theme, string>>();
  const pattern =
    /--color-([a-z0-9-]+)\s*:\s*light-dark\(\s*(#[0-9a-f]{6})\s*,\s*(#[0-9a-f]{6})\s*\)/giu;
  for (const match of source.matchAll(pattern)) {
    const [, name, light, dark] = match;
    if (name && light && dark) {
      tokens.set(name, { light: light.toLowerCase(), dark: dark.toLowerCase() });
    }
  }
  return tokens;
}

function channel(value: number): number {
  const srgb = value / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.x relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
  const red = channel(Number.parseInt(hex.slice(1, 3), 16));
  const green = channel(Number.parseInt(hex.slice(3, 5), 16));
  const blue = channel(Number.parseInt(hex.slice(5, 7), 16));
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(first: string, second: string): number {
  const [lighter, darker] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return ((lighter ?? 0) + 0.05) / ((darker ?? 0) + 0.05);
}

const TEXT = 4.5;
const SURFACES = ['canvas', 'surface', 'surface-raised', 'surface-sunken', 'surface-hover'];
const RAISED = ['canvas', 'surface', 'surface-raised'];

function pairs(foreground: string, backgrounds: readonly string[], minimum = TEXT): Pair[] {
  return backgrounds.map((background) => ({ foreground, background, minimum }));
}

/**
 * Every foreground token on every background it is designed to sit on. Text, icons, focus
 * rings and category strokes must reach 4.5:1. The control outline is a non-text boundary
 * (WCAG 1.4.11) and must reach 3:1; --color-border is a decorative hairline and has no pair.
 */
const PAIRS: readonly Pair[] = [
  ...pairs('text', [...SURFACES, 'accent-soft', 'danger-soft', 'success-soft', 'warning-soft']),
  ...pairs('text-muted', [...SURFACES, 'accent-soft']),
  ...pairs('accent-text', [...SURFACES, 'accent-soft']),
  ...pairs('focus', [...RAISED, 'surface-sunken']),
  ...pairs('on-accent', ['accent', 'accent-hover']),
  ...pairs('on-danger', ['danger', 'danger-hover']),
  ...pairs('danger-text', [...SURFACES, 'danger-soft']),
  ...pairs('success-text', [...RAISED, 'success-soft']),
  ...pairs('warning-text', [...RAISED, 'warning-soft']),
  ...pairs('inverse-text', ['inverse-surface']),
  ...pairs('border-strong', ['canvas', 'surface', 'surface-raised', 'surface-sunken'], 3),
  ...[1, 2, 3, 4, 5, 6, 7, 8].flatMap((index) => [
    ...pairs(`cat-${String(index)}-on`, [`cat-${String(index)}`]),
    ...pairs('text', [`cat-${String(index)}-soft`]),
    ...pairs(`cat-${String(index)}`, [...RAISED, `cat-${String(index)}-soft`]),
  ]),
];

describe('design tokens', () => {
  const tokens = parseColourTokens(css);

  it('declares every colour as a light/dark pair', () => {
    const declared = [...css.matchAll(/--color-([a-z0-9-]+)\s*:/gu)].map((match) => match[1]);
    const paired = new Set(tokens.keys());
    paired.add('backdrop');
    expect(declared.filter((name) => name !== undefined && !paired.has(name))).toEqual([]);
    expect(tokens.size).toBeGreaterThan(40);
  });

  it('covers every pair it checks', () => {
    const missing = PAIRS.flatMap(({ foreground, background }) =>
      [foreground, background].filter((name) => !tokens.has(name)),
    );
    expect(missing).toEqual([]);
  });

  for (const theme of ['light', 'dark'] as const) {
    it(`meets the contrast minimum for every pair in the ${theme} theme`, () => {
      const failures = PAIRS.flatMap(({ foreground, background, minimum }) => {
        const fg = tokens.get(foreground)?.[theme];
        const bg = tokens.get(background)?.[theme];
        if (fg === undefined || bg === undefined) {
          return [`${foreground} on ${background}: missing`];
        }
        const ratio = contrast(fg, bg);
        return ratio >= minimum
          ? []
          : [`${foreground} on ${background}: ${ratio.toFixed(2)} < ${String(minimum)}`];
      });
      expect(failures).toEqual([]);
    });
  }

  it('lets the manual override pin either scheme', () => {
    expect(css).toMatch(/:root\s*\{\s*color-scheme:\s*light dark;/u);
    expect(css).toMatch(/:root\[data-theme='light'\]\s*\{\s*color-scheme:\s*light;/u);
    expect(css).toMatch(/:root\[data-theme='dark'\]\s*\{\s*color-scheme:\s*dark;/u);
  });

  it('collapses motion tokens when reduced motion is requested', () => {
    const reduced = /@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/u.exec(css)?.[1];
    expect(reduced).toBeDefined();
    for (const token of ['instant', 'fast', 'base', 'slow']) {
      expect(reduced).toContain(`--duration-${token}: 0ms`);
    }
  });

  it('computes WCAG contrast correctly', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
  });

  it('loads only self-hosted fonts', () => {
    const fonts = readFileSync(resolve(STYLES, 'fonts.css'), 'utf8');
    const sources = [...fonts.matchAll(/url\('([^']+)'\)/gu)].map((match) => match[1] ?? '');
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.every((source) => source.startsWith('./fonts/'))).toBe(true);
  });
});
