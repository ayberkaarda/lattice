import { DOCUMENT } from '@angular/common';
import { TestBed } from '@angular/core/testing';

import {
  approximateWidth,
  canvasWidth,
  fontFor,
  ICON_GAP,
  ICON_SIZE,
  NodeTextMeasurer,
  TYPOGRAPHY,
  variantForDepth,
  wrapText,
} from './text-measure';
import { TEXT_WIDTH, TextMeasureService } from './text-measure.service';

/** Every character is 10 units wide. */
const fixed = (text: string): number => Array.from(text).length * 10;

describe('wrapText', () => {
  it('keeps short text on one line', () => {
    expect(wrapText('Plan', 100, 4, fixed)).toEqual(['Plan']);
  });

  it('fills words greedily and keeps hard line breaks', () => {
    expect(wrapText('one two three four\nfive', 100, 8, fixed)).toEqual([
      'one two',
      'three four',
      'five',
    ]);
  });

  it('breaks a word that is wider than a line between characters', () => {
    expect(wrapText('abcdefghijkl xy', 50, 8, fixed)).toEqual(['abcde', 'fghij', 'kl xy']);
  });

  it('keeps empty text as one empty line', () => {
    expect(wrapText('', 100, 4, fixed)).toEqual(['']);
  });

  it('cuts extra lines and ends the last kept line with an ellipsis', () => {
    const lines = wrapText('aaaa bbbb cccc dddd', 40, 2, fixed);
    expect(lines).toEqual(['aaaa', 'bbb…']);
  });
});

describe('NodeTextMeasurer', () => {
  it('adds padding, the icon slot and the minimum width to the measured text', () => {
    const widths: string[] = [];
    const measurer = new NodeTextMeasurer((font, text) => {
      widths.push(font);
      return fixed(text);
    }, 'Test Sans');
    const leaf = TYPOGRAPHY.leaf;

    const plain = measurer.measure('Hello world', { variant: 'leaf', icon: false });
    expect(plain).toEqual({
      width: 110 + leaf.padX * 2,
      height: leaf.lineHeight + leaf.padY * 2,
      lines: ['Hello world'],
    });
    expect(widths[0]).toBe('400 14px Test Sans');

    const icon = measurer.measure('Hello world', { variant: 'leaf', icon: true });
    expect(icon.width).toBe(plain.width + ICON_SIZE + ICON_GAP);

    const tiny = measurer.measure('a', { variant: 'root', icon: false });
    expect(tiny.width).toBe(TYPOGRAPHY.root.minWidth);

    const iconOnly = measurer.measure('', { variant: 'leaf', icon: true });
    expect(iconOnly.width).toBe(Math.max(leaf.minWidth, ICON_SIZE + leaf.padX * 2));
  });

  it('caches boxes and word widths', () => {
    const width = vi.fn((_font: string, text: string) => fixed(text));
    const measurer = new NodeTextMeasurer(width, 'Test Sans');
    const first = measurer.measure('alpha beta', { variant: 'branch', icon: false });
    const calls = width.mock.calls.length;

    expect(measurer.measure('alpha beta', { variant: 'branch', icon: false })).toBe(first);
    expect(width.mock.calls.length).toBe(calls);
    expect(measurer.size).toBe(1);
    expect(measurer.lineWidth('alpha beta', 'branch')).toBe(100);
    expect(width.mock.calls.length).toBe(calls);
  });
});

describe('NodeTextMeasurer cache bound (P5-W2-07)', () => {
  it('keeps at most the configured number of boxes and word widths', () => {
    const width = vi.fn((_font: string, text: string) => fixed(text));
    const measurer = new NodeTextMeasurer(width, 'Test Sans', 3);
    for (const text of ['one', 'two', 'three', 'four', 'five']) {
      measurer.measure(text, { variant: 'leaf', icon: false });
    }
    expect(measurer.size).toBeLessThanOrEqual(3);
    expect(measurer.widthEntries).toBeLessThanOrEqual(3);
    // Still correct after an eviction.
    expect(measurer.measure('one', { variant: 'leaf', icon: false }).lines).toEqual(['one']);
  });
});

describe('helpers', () => {
  it('maps depth to a variant', () => {
    expect(variantForDepth(0)).toBe('root');
    expect(variantForDepth(1)).toBe('branch');
    expect(variantForDepth(5)).toBe('leaf');
  });

  it('builds the canvas font shorthand', () => {
    expect(fontFor('root', 'Serif')).toBe('640 18px Serif');
    expect(fontFor('label', 'Serif')).toBe('520 12px Serif');
  });

  it('approximates widths from the font size', () => {
    expect(approximateWidth('400 20px X', 'ab')).toBe(22);
    expect(approximateWidth('bold X', 'a')).toBeCloseTo(7.7);
  });

  it('has no canvas metrics without OffscreenCanvas', () => {
    expect(canvasWidth()).toBeNull();
  });

  it('uses an OffscreenCanvas context when there is one', () => {
    const measureText = vi.fn((text: string) => ({ width: text.length * 3 }));
    const context = { font: '', measureText };
    class FakeOffscreen {
      getContext(): typeof context {
        return context;
      }
    }
    vi.stubGlobal('OffscreenCanvas', FakeOffscreen);
    try {
      const width = canvasWidth();
      expect(width?.('400 14px A', 'abcd')).toBe(12);
      expect(width?.('400 14px A', 'ab')).toBe(6);
      expect(context.font).toBe('400 14px A');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('TextMeasureService', () => {
  it('is ready at once without a font set and measures with the injected width', () => {
    TestBed.configureTestingModule({ providers: [{ provide: TEXT_WIDTH, useValue: () => 50 }] });
    const service = TestBed.inject(TextMeasureService);

    expect(service.ready()).toBe(true);
    expect(service.family).toBe('sans-serif');
    expect(service.measurer().measure('x', { variant: 'leaf', icon: false }).width).toBe(
      50 + TYPOGRAPHY.leaf.padX * 2,
    );
  });

  it('waits for the fonts and starts fresh caches when more faces load', async () => {
    const listeners = new Map<string, () => void>();
    let resolveLoad: () => void = () => undefined;
    const loading = new Promise<void>((resolve) => {
      resolveLoad = resolve;
    });
    const fonts = {
      load: vi.fn(() => loading),
      ready: Promise.resolve(),
      addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
      removeEventListener: vi.fn(),
    };
    const fakeDocument = {
      fonts,
      documentElement: {},
      defaultView: {
        getComputedStyle: () => ({ getPropertyValue: () => " 'Atkinson', sans-serif " }),
      },
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: DOCUMENT, useValue: fakeDocument },
        { provide: TEXT_WIDTH, useValue: (_font: string, text: string) => fixed(text) },
      ],
    });
    const service = TestBed.inject(TextMeasureService);

    expect(service.family).toBe("'Atkinson', sans-serif");
    expect(service.ready()).toBe(false);
    expect(fonts.load).toHaveBeenCalledWith("640 18px 'Atkinson', sans-serif");
    const before = service.measurer();
    listeners.get('loadingdone')?.();
    expect(service.measurer()).toBe(before);

    resolveLoad();
    await vi.waitFor(() => {
      expect(service.ready()).toBe(true);
    });
    const loaded = service.measurer();
    expect(loaded).not.toBe(before);

    listeners.get('loadingdone')?.();
    expect(service.measurer()).not.toBe(loaded);

    TestBed.resetTestingModule();
    expect(fonts.removeEventListener).toHaveBeenCalled();
  });
});
