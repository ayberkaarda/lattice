import { rasterizeSvg, rasterSize } from './rasterize';
import {
  backgroundBehind,
  clearFontCache,
  preloadExportFonts,
  primaryFamily,
  snapshotSvg,
} from './svg-snapshot';

const SVG_NS = 'http://www.w3.org/2000/svg';

function el<K extends keyof SVGElementTagNameMap>(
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

function parse(markup: string): Document {
  return new DOMParser().parseFromString(markup, 'image/svg+xml');
}

let host: HTMLElement;
let sheet: HTMLStyleElement;

beforeEach(() => {
  clearFontCache();
  sheet = document.createElement('style');
  sheet.textContent = `
    @font-face {
      font-family: 'Test Sans';
      font-style: normal;
      font-weight: 400;
      src: url('/fonts/test-sans.woff2') format('woff2');
    }
    @font-face {
      font-family: 'Test Sans';
      font-style: italic;
      src: url('/fonts/test-sans-italic.woff2') format('woff2');
    }
    @font-face {
      font-family: 'Inline Face';
      src: url('data:font/woff2;base64,AAAA');
    }
    .node { fill: #1d6a58; stroke: #165748; stroke-width: 2px; }
    .label { font-family: 'Test Sans', sans-serif; font-style: normal; }
    .ghost { opacity: 0.5; }
  `;
  document.head.appendChild(sheet);
  host = document.createElement('div');
  host.style.backgroundColor = 'rgb(245, 243, 238)';
  document.body.appendChild(host);
});

afterEach(() => {
  host.remove();
  sheet.remove();
});

describe('snapshotSvg', () => {
  it('inlines computed styles as attributes and drops classes, scripts and style elements', async () => {
    const svg = el('svg', { width: '120', height: '80', class: 'canvas' }, host);
    el('style', {}, svg).textContent = '.node { fill: red; }';
    el('rect', { class: 'node', width: '10', height: '10' }, svg);
    el('rect', { class: 'ghost', width: '10', height: '10' }, svg);
    el('script', {}, svg);

    const snapshot = await snapshotSvg({ svg }, { loadFont: () => Promise.reject(new Error('x')) });
    const doc = parse(snapshot.markup);
    const rects = doc.querySelectorAll('rect');

    expect(snapshot.width).toBe(120);
    expect(snapshot.height).toBe(80);
    expect(doc.documentElement.getAttribute('viewBox')).toBe('0 0 120 80');
    expect(doc.querySelector('script')).toBeNull();
    expect(doc.querySelector('[class]')).toBeNull();
    // rects[0] is the added background.
    expect(rects[0]?.getAttribute('fill')).toBe('rgb(245, 243, 238)');
    expect(rects[1]?.getAttribute('fill')).toBe('rgb(29, 106, 88)');
    expect(rects[1]?.getAttribute('stroke-width')).toBe('2px');
    expect(rects[2]?.getAttribute('opacity')).toBe('0.5');
    // The live element is untouched.
    expect(svg.getAttribute('class')).toBe('canvas');
    expect(svg.querySelector('rect')?.hasAttribute('fill')).toBe(false);
  });

  it('fits the world group to the bounds and keeps an explicit background', async () => {
    const svg = el('svg', { width: '400', height: '300', viewBox: '0 0 400 300' }, host);
    const world = el('g', { transform: 'translate(200 150) scale(2)' }, svg);
    el('rect', { x: '-50', y: '-20', width: '100', height: '40' }, world);

    const snapshot = await snapshotSvg({
      svg,
      background: '#ffffff',
      world: { element: world, bounds: { x: -50, y: -20, w: 100, h: 40 }, padding: 10 },
    });
    const doc = parse(snapshot.markup);

    expect(snapshot.width).toBe(120);
    expect(snapshot.height).toBe(60);
    expect(doc.documentElement.getAttribute('viewBox')).toBe('-60 -30 120 60');
    expect(doc.querySelector('g')?.hasAttribute('transform')).toBe(false);
    const backdrop = doc.querySelector('rect');
    expect(backdrop?.getAttribute('fill')).toBe('#ffffff');
    expect(backdrop?.getAttribute('x')).toBe('-60');
    expect(world.getAttribute('transform')).toBe('translate(200 150) scale(2)');
  });

  it('keeps local href references and drops external ones', async () => {
    const svg = el('svg', { width: '40', height: '40' }, host);
    const defs = el('defs', {}, svg);
    el('circle', { id: 'dot', r: '2' }, defs);
    el('use', { href: `${document.baseURI.split('#')[0] ?? ''}#dot` }, svg);
    el('use', { href: 'https://elsewhere.example.test/sprite.svg#dot' }, svg);
    el('image', { href: 'data:image/png;base64,AAAA', width: '1', height: '1' }, svg);
    el('use', { href: '#missing' }, svg);

    const doc = parse((await snapshotSvg({ svg })).markup);
    const uses = doc.querySelectorAll('use');
    expect(uses[0]?.getAttribute('href')).toBe('#dot');
    expect(uses[1]?.hasAttribute('href')).toBe(false);
    expect(uses[2]?.hasAttribute('href')).toBe(false);
    expect(doc.querySelector('image')?.getAttribute('href')).toBe('data:image/png;base64,AAAA');
  });

  it('falls back to the viewBox size and the default padding', async () => {
    const svg = el('svg', { viewBox: '0 0 50 40' }, host);
    const world = el('g', {}, svg);
    const outside = document.createElementNS(SVG_NS, 'g');

    expect((await snapshotSvg({ svg })).width).toBe(50);
    const fitted = await snapshotSvg({
      svg,
      world: { element: world, bounds: { x: 0, y: 0, w: 10, h: 10 } },
    });
    expect(fitted.width).toBe(74);
    // An element outside the SVG is ignored rather than failing the export.
    const stray = await snapshotSvg({
      svg,
      world: { element: outside, bounds: { x: 0, y: 0, w: 10, h: 10 } },
    });
    expect(stray.height).toBe(74);

    const bare = el('svg', {}, host);
    expect((await snapshotSvg({ svg: bare })).width).toBe(300);
  });

  it('embeds only the font faces used by text, as data URLs', async () => {
    const svg = el('svg', { width: '100', height: '20' }, host);
    el('text', { class: 'label' }, svg).textContent = 'Hello';
    const requested: string[] = [];
    const loadFont = (url: string): Promise<Blob> => {
      requested.push(url);
      return Promise.resolve(new Blob(['font-bytes'], { type: 'font/woff2' }));
    };

    const snapshot = await snapshotSvg({ svg }, { loadFont });

    expect(requested).toEqual([new URL('/fonts/test-sans.woff2', document.baseURI).href]);
    const style = parse(snapshot.markup).querySelector('style')?.textContent ?? '';
    expect(style).toContain('@font-face');
    expect(style).toContain('font-family:"Test Sans"');
    expect(style).toContain('src:url("data:font/woff2;base64,');
    expect(style).toContain('format("woff2")');
  });

  it('caches fonts so a later export needs no network, and retries failures', async () => {
    const svg = el('svg', { width: '100', height: '20' }, host);
    el('text', { class: 'label' }, svg).textContent = 'Hi';
    let calls = 0;
    const online = (): Promise<Blob> => {
      calls += 1;
      return Promise.resolve(new Blob(['x'], { type: 'font/woff2' }));
    };
    const offline = (): Promise<Blob> => {
      calls += 1;
      return Promise.reject(new Error('offline'));
    };

    await preloadExportFonts(document, offline);
    expect(calls).toBe(2);
    // The failures were not cached.
    await preloadExportFonts(document, online);
    expect(calls).toBe(4);

    const snapshot = await snapshotSvg({ svg }, { loadFont: offline });
    expect(calls).toBe(4);
    expect(snapshot.markup).toContain('data:font/woff2;base64,');
  });

  it('gives up on a stalled font read, aborts it and tries again next time', async () => {
    const svg = el('svg', { width: '100', height: '20' }, host);
    el('text', { class: 'label' }, svg).textContent = 'Hi';
    const signals: (AbortSignal | undefined)[] = [];
    const stalled = (_url: string, signal?: AbortSignal): Promise<Blob> => {
      signals.push(signal);
      return new Promise<Blob>(() => undefined);
    };
    // A plain object, so the options compile against any version of SnapshotOptions.
    const slow = { loadFont: stalled, fontTimeoutMs: 20 };

    // A warm-up that never answers must not hold the export.
    void preloadExportFonts(document, stalled);
    const first = await snapshotSvg({ svg }, slow);
    expect(parse(first.markup).querySelector('style')).toBeNull();
    // The warm-up read both faces; the export waited on (and aborted) the one its text uses.
    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    // The stalled read was evicted, so a working loader is asked again.
    const second = await snapshotSvg(
      { svg },
      { loadFont: () => Promise.resolve(new Blob(['x'], { type: 'font/woff2' })) },
    );
    expect(second.markup).toContain('data:font/woff2;base64,');
  });

  it('exports without a font block when no font can be read', async () => {
    const svg = el('svg', { width: '100', height: '20' }, host);
    el('text', { class: 'label' }, svg).textContent = 'Hi';
    const snapshot = await snapshotSvg({ svg }, { loadFont: () => Promise.reject(new Error('x')) });
    expect(parse(snapshot.markup).querySelector('style')).toBeNull();
  });
});

describe('snapshot helpers', () => {
  it('reads the primary font family', () => {
    expect(primaryFamily('"Atkinson Hyperlegible Next", ui-sans-serif')).toBe(
      'Atkinson Hyperlegible Next',
    );
    expect(primaryFamily("'Newsreader'")).toBe('Newsreader');
    expect(primaryFamily('')).toBe('');
  });

  it('finds the nearest opaque background, or white', () => {
    const inner = document.createElement('span');
    host.appendChild(inner);
    expect(backgroundBehind(inner)).toBe('rgb(245, 243, 238)');
    const detached = document.createElement('span');
    expect(backgroundBehind(detached)).toBe('#ffffff');
  });

  it('stops waiting for an image that never decodes', async () => {
    const created = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const revoked = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    const revoke = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:x' });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revoke });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // jsdom never loads images, like a decode that hangs.
      const result = rasterizeSvg('<svg xmlns="http://www.w3.org/2000/svg"/>', 10, 10);
      const settled = result.then(
        () => 'resolved',
        (error: unknown) => (error instanceof Error ? error.message : 'rejected'),
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await settled).toBe('The map image took too long to draw.');
      expect(revoke).toHaveBeenCalledWith('blob:x');
    } finally {
      vi.useRealTimers();
      for (const [name, descriptor] of [
        ['createObjectURL', created],
        ['revokeObjectURL', revoked],
      ] as const) {
        if (descriptor) {
          Object.defineProperty(URL, name, descriptor);
        } else {
          Reflect.deleteProperty(URL, name);
        }
      }
    }
  });

  it('keeps canvas sizes inside browser limits', () => {
    expect(rasterSize(100, 50)).toEqual({ width: 200, height: 100, scale: 2 });
    expect(rasterSize(0, 0, 2)).toEqual({ width: 2, height: 2, scale: 2 });
    expect(rasterSize(40_000, 10).width).toBeLessThanOrEqual(16_384);
  });
});
