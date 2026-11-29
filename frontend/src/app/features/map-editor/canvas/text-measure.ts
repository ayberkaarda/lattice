import type { TextMeasurement } from '../layout/layout-tree';

/**
 * Text measurement and line wrapping for node labels (spec 5.4). The same measurer feeds the
 * layout functions and the SVG renderer, so a label is wrapped exactly where its box was sized.
 * This module is framework-free; `TextMeasureService` binds it to the document and its fonts.
 */

/** Typographic role of a node: the root, a first-level branch, or anything deeper. */
export type NodeVariant = 'root' | 'branch' | 'leaf';

/** What the measurer needs to know about a node besides its text. */
export interface MeasureStyle {
  readonly variant: NodeVariant | 'label';
  /** True when the node shows an icon before its text. */
  readonly icon: boolean;
}

export interface NodeTypography {
  /** Font size in CSS pixels (world units at zoom 1). */
  readonly size: number;
  readonly weight: number;
  readonly lineHeight: number;
  readonly padX: number;
  readonly padY: number;
  /** Widest line before wrapping. */
  readonly maxWidth: number;
  /** Narrowest box, so short labels stay easy to hit. */
  readonly minWidth: number;
  /** Lines beyond this are cut and the last kept line ends with an ellipsis. */
  readonly maxLines: number;
}

export const TYPOGRAPHY: Readonly<Record<MeasureStyle['variant'], NodeTypography>> = {
  root: {
    size: 18,
    weight: 640,
    lineHeight: 24,
    padX: 22,
    padY: 13,
    maxWidth: 280,
    minWidth: 120,
    maxLines: 6,
  },
  branch: {
    size: 15,
    weight: 560,
    lineHeight: 20,
    padX: 14,
    padY: 9,
    maxWidth: 240,
    minWidth: 64,
    maxLines: 8,
  },
  leaf: {
    size: 14,
    weight: 400,
    lineHeight: 19,
    padX: 12,
    padY: 7,
    maxWidth: 220,
    minWidth: 48,
    maxLines: 8,
  },
  label: {
    size: 12,
    weight: 520,
    lineHeight: 16,
    padX: 7,
    padY: 3,
    maxWidth: 160,
    minWidth: 0,
    maxLines: 2,
  },
};

/** Icon glyph size and the gap between icon and text, in world units. */
export const ICON_SIZE = 15;
export const ICON_GAP = 7;

const ELLIPSIS = '…';

/** Measures the advance width of `text` set in a CSS `font` shorthand. */
export type TextWidth = (font: string, text: string) => number;

/** The variant for a node at `depth` (0 is the root). */
export function variantForDepth(depth: number): NodeVariant {
  if (depth === 0) {
    return 'root';
  }
  return depth === 1 ? 'branch' : 'leaf';
}

/** Canvas `font` shorthand for a variant in `family`. */
export function fontFor(variant: MeasureStyle['variant'], family: string): string {
  const type = TYPOGRAPHY[variant];
  return `${String(type.weight)} ${String(type.size)}px ${family}`;
}

/**
 * Wraps `text` into lines no wider than `maxWidth`: hard line breaks are kept, words are
 * filled greedily and a word wider than a line is broken between characters. More than
 * `maxLines` lines are cut and the last kept line ends with an ellipsis.
 */
export function wrapText(
  text: string,
  maxWidth: number,
  maxLines: number,
  width: (text: string) => number,
): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\r?\n/u)) {
    let current = '';
    for (const word of paragraph.split(' ')) {
      const candidate = current === '' ? word : `${current} ${word}`;
      if (width(candidate) <= maxWidth) {
        current = candidate;
        continue;
      }
      if (current !== '') {
        lines.push(current);
      }
      current = '';
      for (const char of Array.from(word)) {
        if (current !== '' && width(current + char) > maxWidth) {
          lines.push(current);
          current = char;
        } else {
          current += char;
        }
      }
    }
    lines.push(current);
  }
  if (lines.length <= maxLines) {
    return lines;
  }
  const kept = lines.slice(0, maxLines);
  let last = Array.from(kept[maxLines - 1] ?? '');
  while (last.length > 0 && width(last.join('') + ELLIPSIS) > maxWidth) {
    last = last.slice(0, -1);
  }
  kept[maxLines - 1] = last.join('').trimEnd() + ELLIPSIS;
  return kept;
}

/** A rough width for environments without canvas text metrics (tests, server rendering). */
export const approximateWidth: TextWidth = (font, text) => {
  const size = Number(/(\d+(?:\.\d+)?)px/u.exec(font)?.[1] ?? '14');
  return Array.from(text).length * size * 0.55;
};

/** A {@link TextWidth} backed by a 2D canvas context, or null when none is available. */
export function canvasWidth(): TextWidth | null {
  const context =
    typeof OffscreenCanvas === 'undefined' ? null : new OffscreenCanvas(1, 1).getContext('2d');
  if (context === null) {
    return null;
  }
  let lastFont = '';
  return (font, text) => {
    if (font !== lastFont) {
      context.font = font;
      lastFont = font;
    }
    return context.measureText(text).width;
  };
}

/** Default bound of each measurement cache (boxes and word widths). */
export const MEASURE_CACHE_LIMIT = 20_000;

/**
 * Measures node labels into complete boxes (padding included) and keeps the result, keyed by
 * text, variant, icon and font family. Word widths are cached per font as well, so re-laying out
 * thousands of nodes after an edit only measures what changed. Both caches are bounded: the
 * oldest entries are dropped first, so drafts typed while editing cannot grow them without end.
 */
export class NodeTextMeasurer {
  private readonly boxes = new Map<string, TextMeasurement>();
  private readonly widths = new Map<string, number>();

  constructor(
    private readonly width: TextWidth,
    private readonly family: string,
    private readonly limit = MEASURE_CACHE_LIMIT,
  ) {}

  /** Measures `text` as a node of `style`; the box includes padding and the icon slot. */
  measure(text: string, style: MeasureStyle): TextMeasurement {
    const key = `${style.variant}|${style.icon ? '1' : '0'}|${this.family}|${text}`;
    const cached = this.boxes.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const type = TYPOGRAPHY[style.variant];
    const font = fontFor(style.variant, this.family);
    const lines = wrapText(text, type.maxWidth, type.maxLines, (part) =>
      this.cachedWidth(font, part),
    );
    let content = 0;
    for (const line of lines) {
      content = Math.max(content, this.cachedWidth(font, line));
    }
    const icon = style.icon ? ICON_SIZE + (text === '' ? 0 : ICON_GAP) : 0;
    const box: TextMeasurement = {
      width: Math.ceil(Math.max(type.minWidth, content + icon + type.padX * 2)),
      height: Math.ceil(lines.length * type.lineHeight + type.padY * 2),
      lines,
    };
    remember(this.boxes, key, box, this.limit);
    return box;
  }

  /** Width of one line of `text` in a variant, as used for wrapping. */
  lineWidth(text: string, variant: MeasureStyle['variant']): number {
    return this.cachedWidth(fontFor(variant, this.family), text);
  }

  /** Number of cached boxes (for tests and diagnostics). */
  get size(): number {
    return this.boxes.size;
  }

  /** Number of cached word widths (for tests and diagnostics). */
  get widthEntries(): number {
    return this.widths.size;
  }

  private cachedWidth(font: string, text: string): number {
    const key = `${font}|${text}`;
    let value = this.widths.get(key);
    if (value === undefined) {
      value = this.width(font, text);
      remember(this.widths, key, value, this.limit);
    }
    return value;
  }
}

/** Adds `key` to a bounded cache, dropping the oldest entry once it is full. */
function remember<V>(cache: Map<string, V>, key: string, value: V, limit: number): void {
  if (cache.size >= limit) {
    const oldest = cache.keys().next();
    if (oldest.done !== true) {
      cache.delete(oldest.value);
    }
  }
  cache.set(key, value);
}
