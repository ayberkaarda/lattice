import { describe, expect, it } from 'vitest';

import { canvasWidth, fontFor, NodeTextMeasurer, TYPOGRAPHY } from './text-measure';

const FONT_URL = new URL(
  '../../../../styles/fonts/atkinson-hyperlegible-next-latin-wght-normal.woff2',
  import.meta.url,
).href;
const FAMILY = '"Atkinson Hyperlegible Next", sans-serif';

async function loadFont(): Promise<void> {
  const face = new FontFace('Atkinson Hyperlegible Next', `url(${FONT_URL})`, {
    weight: '200 800',
  });
  document.fonts.add(await face.load());
  await document.fonts.ready;
}

/** Width of `text` as an SVG <text> renders it with the canvas variant's font. */
function svgWidth(text: string, variant: 'root' | 'branch' | 'leaf'): number {
  const type = TYPOGRAPHY[variant];
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'text');
  node.setAttribute('font-family', FAMILY);
  node.setAttribute('font-size', `${String(type.size)}px`);
  node.setAttribute('font-weight', String(type.weight));
  node.textContent = text;
  svg.append(node);
  document.body.append(svg);
  const width = node.getComputedTextLength();
  svg.remove();
  return width;
}

describe('text measurement in a real browser', () => {
  it('measures with canvas metrics that match SVG text rendering', async () => {
    await loadFont();
    const width = canvasWidth();
    expect(width).not.toBeNull();
    if (width === null) return;

    for (const variant of ['root', 'branch', 'leaf'] as const) {
      const text = 'Customer interviews and pricing';
      const canvas = width(fontFor(variant, FAMILY), text);
      expect(canvas).toBeGreaterThan(0);
      expect(Math.abs(canvas - svgWidth(text, variant))).toBeLessThan(1);
    }
  });

  it('wraps long labels inside the variant width and sizes the box around them', async () => {
    await loadFont();
    const width = canvasWidth();
    if (width === null) throw new Error('no canvas');
    const measurer = new NodeTextMeasurer(width, FAMILY);
    const text =
      'Interview twelve design partners about how they plan launches across teams and tools';

    const box = measurer.measure(text, { variant: 'leaf', icon: false });
    const type = TYPOGRAPHY.leaf;

    expect(box.lines.length).toBeGreaterThan(1);
    expect(box.lines.join(' ')).toBe(text);
    for (const line of box.lines) {
      expect(measurer.lineWidth(line, 'leaf')).toBeLessThanOrEqual(type.maxWidth);
      expect(svgWidth(line, 'leaf')).toBeLessThanOrEqual(type.maxWidth + 1);
    }
    expect(box.height).toBe(box.lines.length * type.lineHeight + type.padY * 2);
    expect(box.width).toBeLessThanOrEqual(type.maxWidth + type.padX * 2 + 1);
  });

  it('gives bolder, larger variants wider boxes and caches each result', async () => {
    await loadFont();
    const width = canvasWidth();
    if (width === null) throw new Error('no canvas');
    const measurer = new NodeTextMeasurer(width, FAMILY);

    const leaf = measurer.measure('Roadmap', { variant: 'leaf', icon: false });
    const branch = measurer.measure('Roadmap', { variant: 'branch', icon: false });
    const root = measurer.measure('Roadmap', { variant: 'root', icon: false });
    const withIcon = measurer.measure('Roadmap', { variant: 'leaf', icon: true });

    expect(branch.width).toBeGreaterThanOrEqual(leaf.width);
    expect(root.width).toBeGreaterThan(branch.width);
    expect(withIcon.width).toBeGreaterThan(leaf.width);
    expect(measurer.measure('Roadmap', { variant: 'leaf', icon: false })).toBe(leaf);
    expect(measurer.size).toBe(4);
  });
});
