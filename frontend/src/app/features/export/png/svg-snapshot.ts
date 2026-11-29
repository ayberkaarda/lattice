/**
 * Turns a live SVG element into a self-contained SVG document: every element carries its
 * computed presentation styles inline (so classes, tokens and theme no longer matter), the
 * fonts the text uses are embedded as `data:` URLs, and the frame is fixed in pixels.
 *
 * Framework-free on purpose: it runs in the browser-mode test suite without Angular.
 */

/** A rectangle in SVG user units (the same shape as the layout's `Rect`). */
export interface ExportRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/**
 * What to export. Without `world` the PNG shows the SVG exactly as it is on screen (the current
 * viewport). With `world`, the transform of `world.element` (the pan/zoom group) is dropped and
 * the frame is fitted to `world.bounds` plus `world.padding`, so the whole rendered tree is shown.
 */
export interface PngSource {
  readonly svg: SVGSVGElement;
  readonly world?: {
    readonly element: SVGGraphicsElement;
    readonly bounds: ExportRect;
    /** World units around the bounds. Defaults to 32. */
    readonly padding?: number;
  };
  /** CSS colour painted behind the content. Defaults to the nearest opaque page background. */
  readonly background?: string;
}

export interface SvgSnapshot {
  /** Serialized SVG document. */
  readonly markup: string;
  /** Frame size in CSS pixels. */
  readonly width: number;
  readonly height: number;
}

/** Loads a font file; injectable so tests and offline caches can supply the bytes. */
export type FontLoader = (url: string, signal?: AbortSignal) => Promise<Blob>;

/** Longest wait for one font file; the export then goes on with system fonts. */
export const FONT_TIMEOUT_MS = 8_000;

export interface SnapshotOptions {
  readonly loadFont?: FontLoader;
  /** Longest wait for each font file. Defaults to {@link FONT_TIMEOUT_MS}. */
  readonly fontTimeoutMs?: number;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

interface StyleProperty {
  readonly name: string;
  /** Inherited properties are written only where they differ from the parent. */
  readonly inherited: boolean;
  /** Initial value(s) of a non-inherited property; matching values are not written. */
  readonly initial?: readonly string[];
}

/**
 * Presentation properties that decide how SVG content paints. They are written as SVG
 * presentation attributes, not `style` attributes, so the page's Content-Security-Policy (no
 * inline styles) never interferes and the copy needs no stylesheet.
 */
const STYLE_PROPERTIES: readonly StyleProperty[] = [
  { name: 'fill', inherited: true },
  { name: 'fill-opacity', inherited: true },
  { name: 'fill-rule', inherited: true },
  { name: 'stroke', inherited: true },
  { name: 'stroke-width', inherited: true },
  { name: 'stroke-opacity', inherited: true },
  { name: 'stroke-dasharray', inherited: true },
  { name: 'stroke-dashoffset', inherited: true },
  { name: 'stroke-linecap', inherited: true },
  { name: 'stroke-linejoin', inherited: true },
  { name: 'stroke-miterlimit', inherited: true },
  { name: 'marker-start', inherited: true },
  { name: 'marker-mid', inherited: true },
  { name: 'marker-end', inherited: true },
  { name: 'paint-order', inherited: true },
  { name: 'color', inherited: true },
  { name: 'visibility', inherited: true },
  { name: 'font-family', inherited: true },
  { name: 'font-size', inherited: true },
  { name: 'font-weight', inherited: true },
  { name: 'font-style', inherited: true },
  { name: 'letter-spacing', inherited: true },
  { name: 'word-spacing', inherited: true },
  { name: 'text-anchor', inherited: true },
  { name: 'dominant-baseline', inherited: true },
  { name: 'white-space', inherited: true },
  { name: 'shape-rendering', inherited: true },
  { name: 'text-rendering', inherited: true },
  { name: 'opacity', inherited: false, initial: ['1'] },
  { name: 'display', inherited: false, initial: ['inline'] },
  { name: 'baseline-shift', inherited: false, initial: ['0px', 'baseline'] },
  { name: 'vector-effect', inherited: false, initial: ['none'] },
  { name: 'clip-path', inherited: false, initial: ['none'] },
  { name: 'mask', inherited: false, initial: ['none'] },
  { name: 'filter', inherited: false, initial: ['none'] },
];

const TEXT_TAGS = new Set(['text', 'tspan', 'textPath']);
const DROPPED_TAGS = new Set(['script', 'foreignObject', 'style']);
const TRANSPARENT = new Set(['transparent', 'rgba(0, 0, 0, 0)', 'rgb(0 0 0 / 0)']);
const DEFAULT_PADDING = 32;
const FONT_FACE = /^\s*@font-face\b/i;

function view(element: Element): Window {
  return element.ownerDocument.defaultView ?? window;
}

function parseViewBox(value: string | null): number[] {
  if (value === null) {
    return [];
  }
  const numbers = value
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  return numbers.length === 4 && numbers.every(Number.isFinite) ? numbers : [];
}

function sizeOf(svg: SVGSVGElement): { width: number; height: number } {
  const rect = svg.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) {
    return { width: rect.width, height: rect.height };
  }
  const width = Number.parseFloat(svg.getAttribute('width') ?? '');
  const height = Number.parseFloat(svg.getAttribute('height') ?? '');
  if (width > 0 && height > 0) {
    return { width, height };
  }
  const [, , boxWidth = 0, boxHeight = 0] = parseViewBox(svg.getAttribute('viewBox'));
  if (boxWidth > 0 && boxHeight > 0) {
    return { width: boxWidth, height: boxHeight };
  }
  return { width: 300, height: 150 };
}

/** The nearest opaque background behind `element`, or white. */
export function backgroundBehind(element: Element): string {
  const win = view(element);
  for (let current: Element | null = element; current !== null; current = current.parentElement) {
    const color = win.getComputedStyle(current).backgroundColor;
    if (color !== '' && !TRANSPARENT.has(color)) {
      return color;
    }
  }
  return '#ffffff';
}

/** Writes the computed presentation of `source` onto `target` as attributes. */
function copyPresentation(
  source: Element,
  target: Element,
  parent: CSSStyleDeclaration | null,
  win: Window,
): CSSStyleDeclaration {
  const computed = win.getComputedStyle(source);
  for (const property of STYLE_PROPERTIES) {
    const value = computed.getPropertyValue(property.name);
    const redundant =
      value === '' ||
      (property.inherited
        ? parent !== null && parent.getPropertyValue(property.name) === value
        : property.initial?.includes(value) === true);
    if (redundant) {
      target.removeAttribute(property.name);
    } else {
      target.setAttribute(property.name, value);
    }
  }
  // A transform set through CSS (not the attribute) is kept as an equivalent matrix.
  const transform = computed.getPropertyValue('transform');
  if (!source.hasAttribute('transform') && transform !== '' && transform !== 'none') {
    target.setAttribute('transform', transform);
  }
  target.removeAttribute('style');
  target.removeAttribute('class');
  return computed;
}

/** The first family of a `font-family` list, unquoted. */
export function primaryFamily(fontFamily: string): string {
  const first = fontFamily.split(',')[0] ?? '';
  return first.trim().replace(/^["']|["']$/g, '');
}

/**
 * Copies computed styles from `source` onto `target` (a deep clone of it), walking both trees
 * in step. Returns the font families and styles used by text.
 */
function inlineStyles(
  source: Element,
  target: Element,
  parent: CSSStyleDeclaration | null,
  win: Window,
  fonts: Map<string, Set<string>>,
): void {
  const computed = copyPresentation(source, target, parent, win);
  if (TEXT_TAGS.has(source.localName)) {
    const family = primaryFamily(computed.getPropertyValue('font-family'));
    if (family !== '') {
      const styles = fonts.get(family) ?? new Set<string>();
      styles.add(computed.getPropertyValue('font-style') || 'normal');
      fonts.set(family, styles);
    }
  }
  const sourceChildren = Array.from(source.children);
  const targetChildren = Array.from(target.children);
  for (let index = 0; index < sourceChildren.length; index += 1) {
    const sourceChild = sourceChildren[index];
    const targetChild = targetChildren[index];
    if (sourceChild === undefined || targetChild === undefined) {
      continue;
    }
    if (DROPPED_TAGS.has(sourceChild.localName)) {
      targetChild.remove();
      continue;
    }
    inlineStyles(sourceChild, targetChild, computed, win, fonts);
  }
}

/** Index path from `root` down to `element`, or null when it is not a descendant. */
function pathTo(root: Element, element: Element): number[] | null {
  const path: number[] = [];
  for (let current: Element | null = element; current !== root; current = current.parentElement) {
    if (current === null) {
      return null;
    }
    const parent: Element | null = current.parentElement;
    if (parent === null) {
      return null;
    }
    path.unshift(Array.prototype.indexOf.call(parent.children, current));
  }
  return path;
}

function follow(root: Element, path: readonly number[]): Element | null {
  let current: Element | null = root;
  for (const index of path) {
    current = current.children.item(index);
    if (current === null) {
      return null;
    }
  }
  return current;
}

/** Presentation attributes whose value can hold `url(...)` references. */
const REFERENCE_ATTRIBUTES = [
  'fill',
  'stroke',
  'marker-start',
  'marker-mid',
  'marker-end',
  'clip-path',
  'mask',
  'filter',
] as const;
const URL_REFERENCE = /url\(\s*(['"]?)([^'")]*)\1\s*\)/g;
const XLINK_NS = 'http://www.w3.org/1999/xlink';

function withoutHash(url: string): string {
  const hash = url.indexOf('#');
  return hash < 0 ? url : url.slice(0, hash);
}

function fragmentOf(reference: string): string | null {
  const hash = reference.indexOf('#');
  if (hash < 0) {
    return null;
  }
  try {
    return decodeURIComponent(reference.slice(hash + 1));
  } catch {
    return reference.slice(hash + 1);
  }
}

/**
 * Computed values name definitions by absolute document URL (`url("https://host/page#id")`),
 * which inside the exported image would point at the page, not at the copy. References to
 * definitions inside the SVG become fragment URLs (`url(#id)`); references to anything else
 * are dropped, keeping a paint fallback colour when there is one.
 */
function localizeReferences(clone: Element, doc: Document): void {
  const elements = [clone, ...Array.from(clone.querySelectorAll('*'))];
  const ids = new Set(elements.map((element) => element.id).filter((id) => id !== ''));
  const here = withoutHash(doc.URL);
  /** True for `#id` and for URLs of this document (what the canvas writes); false elsewhere. */
  const sameDocument = (reference: string): boolean => {
    const before = reference.slice(0, reference.indexOf('#'));
    if (before === '') {
      return true;
    }
    try {
      return withoutHash(new URL(before, doc.baseURI).href) === here;
    } catch {
      return false;
    }
  };
  const local = (reference: string): string | null => {
    const id = fragmentOf(reference);
    return id !== null && ids.has(id) && sameDocument(reference) ? id : null;
  };
  for (const element of elements) {
    for (const name of REFERENCE_ATTRIBUTES) {
      const value = element.getAttribute(name);
      if (value?.includes('url(') !== true) {
        continue;
      }
      const next = value
        .replace(URL_REFERENCE, (_match: string, _quote: string, reference: string) => {
          const id = local(reference);
          return id === null ? '' : `url(#${id})`;
        })
        .trim();
      element.setAttribute(name, next === '' ? 'none' : next);
    }
    for (const namespace of [null, XLINK_NS]) {
      const href = element.getAttributeNS(namespace, 'href');
      if (href === null || href.startsWith('data:')) {
        continue;
      }
      const id = local(href);
      if (id !== null) {
        element.setAttributeNS(namespace, namespace === null ? 'href' : 'xlink:href', `#${id}`);
      } else if (element.localName === 'use' || element.localName === 'image') {
        element.removeAttributeNS(namespace, 'href');
      }
    }
  }
}

interface FontFaceSource {
  readonly family: string;
  readonly style: string;
  readonly weight: string;
  readonly stretch: string;
  readonly unicodeRange: string;
  readonly url: string;
  readonly format: string | null;
}

function fontFaceRules(doc: Document): FontFaceSource[] {
  const faces: FontFaceSource[] = [];
  for (const sheet of Array.from(doc.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      // A cross-origin stylesheet cannot be read; its fonts are skipped.
      continue;
    }
    const base = sheet.href ?? doc.baseURI;
    for (const rule of Array.from(rules)) {
      if (!FONT_FACE.test(rule.cssText) || !('style' in rule)) {
        continue;
      }
      const style = (rule as CSSFontFaceRule).style;
      const src = style.getPropertyValue('src');
      const match =
        /url\(\s*(['"]?)([^'")]+)\1\s*\)(?:\s*format\(\s*(['"]?)([^'")]+)\3\s*\))?/i.exec(src);
      const href = match?.[2];
      if (href === undefined || href.startsWith('data:')) {
        continue;
      }
      let url: string;
      try {
        url = new URL(href, base).href;
      } catch {
        continue;
      }
      faces.push({
        family: primaryFamily(style.getPropertyValue('font-family')),
        style: style.getPropertyValue('font-style') || 'normal',
        weight: style.getPropertyValue('font-weight') || 'normal',
        stretch: style.getPropertyValue('font-stretch'),
        unicodeRange: style.getPropertyValue('unicode-range'),
        url,
        format: match?.[4] ?? null,
      });
    }
  }
  return faces;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('The font could not be read.'));
      }
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error('The font could not be read.'));
    };
    reader.readAsDataURL(blob);
  });
}

interface CachedFont {
  readonly result: Promise<string | null>;
  readonly controller: AbortController;
}

const fontCache = new Map<string, CachedFont>();

async function defaultLoadFont(url: string, signal?: AbortSignal): Promise<Blob> {
  const response = await fetch(url, { credentials: 'same-origin', ...(signal ? { signal } : {}) });
  if (!response.ok) {
    throw new Error(`Font request failed with ${String(response.status)}.`);
  }
  return response.blob();
}

/**
 * The font file at `url` as a `data:` URL, cached for the page's lifetime so an export made
 * after the connection dropped still embeds fonts that were read earlier. Null when the file
 * cannot be read within `timeoutMs`: a stalled read is aborted and evicted, so it never holds
 * an export and the next export asks again.
 */
function fontDataUrl(url: string, load: FontLoader, timeoutMs: number): Promise<string | null> {
  let entry = fontCache.get(url);
  if (entry === undefined) {
    const controller = new AbortController();
    const result = load(url, controller.signal)
      .then(blobToDataUrl)
      .catch(() => {
        if (fontCache.get(url)?.controller === controller) {
          fontCache.delete(url);
        }
        return null;
      });
    entry = { result, controller };
    fontCache.set(url, entry);
  }
  const current = entry;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (fontCache.get(url) === current) {
        fontCache.delete(url);
      }
      current.controller.abort();
      resolve(null);
    }, timeoutMs);
    void current.result.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

/** Forgets cached font files (tests). */
export function clearFontCache(): void {
  fontCache.clear();
}

/**
 * Reads the document's font files ahead of time so a later export works offline. Safe to call
 * repeatedly; failures are ignored (the export then falls back to system fonts).
 */
export async function preloadExportFonts(
  doc: Document = document,
  load: FontLoader = defaultLoadFont,
  timeoutMs: number = FONT_TIMEOUT_MS,
): Promise<void> {
  await Promise.all(fontFaceRules(doc).map((face) => fontDataUrl(face.url, load, timeoutMs)));
}

function quoteCss(value: string): string {
  return `"${value.replace(/["\\]/g, '\\$&')}"`;
}

async function embeddedFontCss(
  doc: Document,
  used: ReadonlyMap<string, ReadonlySet<string>>,
  load: FontLoader,
  timeoutMs: number,
): Promise<string> {
  const faces = fontFaceRules(doc).filter((face) => used.get(face.family)?.has(face.style));
  const rules = await Promise.all(
    faces.map(async (face) => {
      const data = await fontDataUrl(face.url, load, timeoutMs);
      if (data === null) {
        return '';
      }
      const format = face.format === null ? '' : ` format(${quoteCss(face.format)})`;
      const declarations = [
        `font-family:${quoteCss(face.family)}`,
        `font-style:${face.style}`,
        `font-weight:${face.weight}`,
        face.stretch === '' ? '' : `font-stretch:${face.stretch}`,
        face.unicodeRange === '' ? '' : `unicode-range:${face.unicodeRange}`,
        `src:url(${quoteCss(data)})${format}`,
      ].filter((part) => part !== '');
      return `@font-face{${declarations.join(';')}}`;
    }),
  );
  return rules.filter((rule) => rule !== '').join('\n');
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Builds a standalone SVG document from `source`. The live element is never modified.
 */
export async function snapshotSvg(
  source: PngSource,
  options: SnapshotOptions = {},
): Promise<SvgSnapshot> {
  const svg = source.svg;
  const doc = svg.ownerDocument;
  const win = view(svg);
  const clone = svg.cloneNode(true) as SVGSVGElement;
  const fonts = new Map<string, Set<string>>();
  inlineStyles(svg, clone, null, win, fonts);
  localizeReferences(clone, doc);

  let width: number;
  let height: number;
  let viewBox: string;
  const world = source.world;
  if (world === undefined) {
    ({ width, height } = sizeOf(svg));
    const box = svg.getAttribute('viewBox');
    viewBox = box ?? `0 0 ${String(round(width))} ${String(round(height))}`;
  } else {
    const path = pathTo(svg, world.element);
    const target = path === null ? null : follow(clone, path);
    target?.removeAttribute('transform');
    const padding = world.padding ?? DEFAULT_PADDING;
    const bounds = world.bounds;
    width = Math.max(1, bounds.w + 2 * padding);
    height = Math.max(1, bounds.h + 2 * padding);
    viewBox = [bounds.x - padding, bounds.y - padding, width, height]
      .map((value) => String(round(value)))
      .join(' ');
  }

  // XMLSerializer declares the SVG namespace itself; setting xmlns too would duplicate it.
  clone.setAttribute('width', String(round(width)));
  clone.setAttribute('height', String(round(height)));
  clone.setAttribute('viewBox', viewBox);
  clone.removeAttribute('tabindex');
  clone.removeAttribute('role');
  clone.removeAttribute('aria-label');

  const [minX = 0, minY = 0, boxWidth = width, boxHeight = height] = parseViewBox(viewBox);
  const backdrop = doc.createElementNS(SVG_NS, 'rect');
  backdrop.setAttribute('x', String(minX));
  backdrop.setAttribute('y', String(minY));
  backdrop.setAttribute('width', String(boxWidth));
  backdrop.setAttribute('height', String(boxHeight));
  backdrop.setAttribute('fill', source.background ?? backgroundBehind(svg));
  clone.insertBefore(backdrop, clone.firstChild);

  const css = await embeddedFontCss(
    doc,
    fonts,
    options.loadFont ?? defaultLoadFont,
    options.fontTimeoutMs ?? FONT_TIMEOUT_MS,
  );
  if (css !== '') {
    const style = doc.createElementNS(SVG_NS, 'style');
    style.textContent = css;
    clone.insertBefore(style, clone.firstChild);
  }

  const markup = new XMLSerializer().serializeToString(clone);
  return { markup, width, height };
}
