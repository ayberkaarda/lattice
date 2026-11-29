import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { exportPng } from './png-export';
import { MAX_CANVAS_AREA, MAX_CANVAS_SIDE, rasterSize } from './rasterize';
import { clearFontCache, preloadExportFonts, snapshotSvg } from './svg-snapshot';

const FONT_URL = new URL(
  '../../../../styles/fonts/atkinson-hyperlegible-next-latin-wght-normal.woff2',
  import.meta.url,
).href;

const SVG_NS = 'http://www.w3.org/2000/svg';

let fixture: HTMLElement;
let sheet: HTMLStyleElement;

function svgElement<K extends keyof SVGElementTagNameMap>(
  name: K,
  attributes: Record<string, string>,
  parent: Element,
): SVGElementTagNameMap[K] {
  const element = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attributes)) {
    element.setAttribute(key, value);
  }
  parent.appendChild(element);
  return element;
}

/** Decodes a PNG and returns a reader for single pixels. */
async function decode(blob: Blob): Promise<{
  width: number;
  height: number;
  pixel: (x: number, y: number) => [number, number, number, number];
}> {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('no 2d context');
  context.drawImage(bitmap, 0, 0);
  const data = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
  return {
    width: bitmap.width,
    height: bitmap.height,
    pixel: (x, y) => {
      const offset = (y * bitmap.width + x) * 4;
      return [
        data[offset] ?? -1,
        data[offset + 1] ?? -1,
        data[offset + 2] ?? -1,
        data[offset + 3] ?? -1,
      ];
    },
  };
}

function expectColour(actual: readonly number[], expected: readonly number[], tolerance = 2): void {
  expected.forEach((channel, index) => {
    expect(Math.abs((actual[index] ?? -999) - channel)).toBeLessThanOrEqual(tolerance);
  });
}

beforeEach(() => {
  clearFontCache();
  sheet = document.createElement('style');
  sheet.textContent = `
    @font-face {
      font-family: 'Atkinson Hyperlegible Next';
      font-style: normal;
      font-weight: 200 800;
      src: url('${FONT_URL}') format('woff2');
    }
    :root { --test-ink: #1d6a58; --test-page: #f5f3ee; }
    .page { background: var(--test-page); }
    .node { fill: var(--test-ink); stroke: none; }
    .label { fill: #1e1c19; font: 600 20px 'Atkinson Hyperlegible Next', sans-serif; }
    .edge { stroke: #2f5db8; stroke-width: 4px; stroke-dasharray: 6 4; fill: none; }
  `;
  document.head.appendChild(sheet);
  fixture = document.createElement('div');
  fixture.className = 'page';
  fixture.style.cssText = 'position:absolute;left:0;top:0;';
  document.body.appendChild(fixture);
});

afterEach(() => {
  fixture.remove();
  sheet.remove();
});

describe('PNG export pipeline', () => {
  it('renders the on-screen SVG at 2x with class and token styles inlined', async () => {
    const svg = svgElement('svg', { width: '200', height: '100' }, fixture);
    svgElement('rect', { class: 'node', x: '0', y: '0', width: '100', height: '100' }, svg);
    // Positioned through a CSS transform, which has no attribute to clone.
    const shifted = svgElement('g', {}, svg);
    shifted.style.transform = 'translate(100px, 0px)';
    svgElement('rect', { x: '0', y: '0', width: '100', height: '100', fill: '#b42a1f' }, shifted);

    const snapshot = await snapshotSvg({ svg });
    expect(snapshot.markup).not.toMatch(/\s(style|class)="/);

    const blob = await exportPng({ svg });
    expect(blob.type).toBe('image/png');
    const image = await decode(blob);

    expect(image.width).toBe(400);
    expect(image.height).toBe(200);
    // Left half: the class + custom property fill survived serialization.
    expectColour(image.pixel(100, 100), [0x1d, 0x6a, 0x58, 255]);
    // Right half: the presentation attribute, moved by the CSS transform.
    expectColour(image.pixel(300, 100), [0xb4, 0x2a, 0x1f, 255]);
    // The live element keeps its classes and gains no inline styles.
    expect(svg.querySelector('rect')?.getAttribute('class')).toBe('node');
    expect(svg.querySelector('rect')?.hasAttribute('style')).toBe(false);
  });

  it('fits the world group to the given bounds and paints the page background', async () => {
    const svg = svgElement('svg', { width: '300', height: '300' }, fixture);
    const world = svgElement('g', { transform: 'translate(150 150) scale(3)' }, svg);
    svgElement('rect', { x: '10', y: '10', width: '20', height: '20', fill: '#2f5db8' }, world);

    const image = await decode(
      await exportPng({
        svg,
        world: { element: world, bounds: { x: 10, y: 10, w: 20, h: 20 }, padding: 5 },
      }),
    );

    // (20 + 2 * 5) world units at 2x.
    expect(image.width).toBe(60);
    expect(image.height).toBe(60);
    expectColour(image.pixel(30, 30), [0x2f, 0x5d, 0xb8, 255]);
    // The padding shows the nearest opaque background (the page token).
    expectColour(image.pixel(2, 2), [0xf5, 0xf3, 0xee, 255]);
    expect(world.getAttribute('transform')).toBe('translate(150 150) scale(3)');
  });

  it('embeds the used font as a data URL and keeps dashed strokes', async () => {
    const svg = svgElement('svg', { width: '240', height: '60' }, fixture);
    svgElement('path', { class: 'edge', d: 'M0 50 H240' }, svg);
    const text = svgElement('text', { class: 'label', x: '10', y: '30' }, svg);
    text.textContent = 'Lattice';
    await document.fonts.load("600 20px 'Atkinson Hyperlegible Next'");

    const snapshot = await snapshotSvg({ svg, background: '#ffffff' });
    expect(snapshot.markup).toContain('@font-face');
    expect(snapshot.markup).toContain('data:font/woff2;base64,');
    expect(snapshot.markup).toContain('stroke-dasharray');
    expect(snapshot.markup).not.toContain('class=');

    const image = await decode(await exportPng({ svg, background: '#ffffff' }));
    let inked = 0;
    for (let x = 20; x < 200; x += 1) {
      const [red] = image.pixel(x, 50);
      if (red < 128) inked += 1;
    }
    // The label's glyphs are drawn (dark pixels on the text's middle line).
    expect(inked).toBeGreaterThan(10);
    // The dash pattern alternates stroke and background along the edge (y = 50 -> 100 at 2x).
    const samples = Array.from({ length: 40 }, (_, index) => image.pixel(index * 2, 100)[2]);
    expect(samples.some((blue) => blue > 150 && blue < 200)).toBe(true);
    expect(samples.some((blue) => blue === 255)).toBe(true);
  });

  it('keeps working without the network once fonts were preloaded', async () => {
    let requests = 0;
    const load = async (url: string): Promise<Blob> => {
      requests += 1;
      const response = await fetch(url);
      return response.blob();
    };
    await preloadExportFonts(document, load);
    expect(requests).toBe(1);

    const svg = svgElement('svg', { width: '100', height: '40' }, fixture);
    const text = svgElement('text', { class: 'label', x: '4', y: '28' }, svg);
    text.textContent = 'Offline';
    const offline = (): Promise<Blob> => Promise.reject(new Error('offline'));

    const snapshot = await snapshotSvg({ svg }, { loadFont: offline });
    expect(snapshot.markup).toContain('data:font/woff2;base64,');
    expect(requests).toBe(1);
  });

  it('points absolute paint references at the cloned definitions', async () => {
    // The canvas refers to its pattern and marker by document URL (`url('<page>#id')`).
    const base = location.href.split('#')[0] ?? '';
    const svg = svgElement('svg', { width: '100', height: '100' }, fixture);
    const defs = svgElement('defs', {}, svg);
    const grid = svgElement(
      'pattern',
      { id: 'lt-test-grid', width: '10', height: '10', patternUnits: 'userSpaceOnUse' },
      defs,
    );
    svgElement('rect', { width: '10', height: '10', fill: '#2f5db8' }, grid);
    const arrow = svgElement(
      'marker',
      {
        id: 'lt-test-arrow',
        viewBox: '0 0 10 10',
        refX: '10',
        refY: '5',
        markerWidth: '20',
        markerHeight: '20',
        markerUnits: 'userSpaceOnUse',
        orient: 'auto',
      },
      defs,
    );
    svgElement('path', { d: 'M0 0 L10 5 L0 10 z', fill: '#b42a1f' }, arrow);
    svgElement(
      'rect',
      { x: '0', y: '0', width: '40', height: '40', fill: `url('${base}#lt-test-grid')` },
      svg,
    );
    svgElement(
      'path',
      {
        d: 'M10 80 H90',
        stroke: '#1e1c19',
        'stroke-width': '2',
        'marker-end': `url('${base}#lt-test-arrow')`,
      },
      svg,
    );

    const snapshot = await snapshotSvg({ svg, background: '#ffffff' });
    expect(snapshot.markup).not.toContain(base);
    expect(snapshot.markup).toContain('url(#lt-test-grid)');
    expect(snapshot.markup).toContain('url(#lt-test-arrow)');

    const image = await decode(await exportPng({ svg, background: '#ffffff' }));
    // Grid pattern fill inside the rect.
    expectColour(image.pixel(40, 40), [0x2f, 0x5d, 0xb8, 255]);
    // Arrowhead drawn at the end of the edge (marker point (5, 3) maps to (80, 76)).
    expectColour(image.pixel(160, 152), [0xb4, 0x2a, 0x1f, 255]);
  });

  it('drops references to definitions outside the SVG', async () => {
    const svg = svgElement('svg', { width: '20', height: '20' }, fixture);
    // Same id as a local definition, but another document: still not ours.
    svgElement('pattern', { id: 'p', width: '4', height: '4' }, svgElement('defs', {}, svg));
    svgElement(
      'rect',
      { width: '20', height: '20', fill: `url('https://elsewhere.example.test/x.svg#p')` },
      svg,
    );
    const snapshot = await snapshotSvg({ svg, background: '#ffffff' });
    expect(snapshot.markup).not.toContain('elsewhere.example.test');
  });

  it('lowers the ratio so huge maps stay within canvas limits', () => {
    expect(rasterSize(800, 600)).toEqual({ width: 1600, height: 1200, scale: 2 });
    const wide = rasterSize(20_000, 100);
    expect(wide.width).toBeLessThanOrEqual(MAX_CANVAS_SIDE);
    const big = rasterSize(6000, 6000);
    expect(big.width * big.height).toBeLessThanOrEqual(MAX_CANVAS_AREA);
    expect(big.scale).toBeLessThan(1);
  });
});
