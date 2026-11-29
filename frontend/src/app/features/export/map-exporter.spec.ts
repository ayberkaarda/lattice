import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { ApiError } from '../../core/http/api-error';
import { type ExportFile, ExportsApi } from '../../core/http/exports-api';
import { fileNameFor, FileSaver } from './file-saver';
import {
  EXPORT_FONT_PRELOADER,
  MapExporter,
  NothingToExportError,
  PNG_RENDERER,
} from './map-exporter';
import type { PngSource } from './png/svg-snapshot';

const MAP_ID = '01900000-0000-7000-8000-000000000001';

function file(filename: string): ExportFile {
  return {
    filename,
    mediaType: 'text/markdown',
    text: '- Root',
    blob: new Blob(['- Root'], { type: 'text/markdown' }),
  };
}

function setup(options: { download?: ExportsApi['download']; preload?: () => Promise<void> } = {}) {
  const saved: { blob: Blob; filename: string }[] = [];
  const rendered: PngSource[] = [];
  const png = new Blob(['png'], { type: 'image/png' });
  const preload = vi.fn(options.preload ?? (() => Promise.resolve()));
  TestBed.configureTestingModule({
    providers: [
      {
        provide: ExportsApi,
        useValue: { download: options.download ?? (() => of(file('Roadmap.md'))) },
      },
      {
        provide: FileSaver,
        useValue: { save: (blob: Blob, filename: string) => saved.push({ blob, filename }) },
      },
      {
        provide: PNG_RENDERER,
        useValue: (source: PngSource) => {
          rendered.push(source);
          return Promise.resolve(png);
        },
      },
      { provide: EXPORT_FONT_PRELOADER, useValue: preload },
    ],
  });
  return { exporter: TestBed.inject(MapExporter), saved, rendered, png, preload };
}

describe('MapExporter', () => {
  it('renders the PNG from the provided source and saves it under the map title', async () => {
    const { exporter, saved, rendered, png } = setup();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');

    const name = await exporter.png(() => Promise.resolve({ svg }), 'Q3 / Roadmap');

    expect(name).toBe('Q3 Roadmap.png');
    expect(rendered[0]?.svg).toBe(svg);
    expect(saved).toEqual([{ blob: png, filename: 'Q3 Roadmap.png' }]);
  });

  it('refuses a PNG export while there is no SVG', async () => {
    const { exporter, saved } = setup();
    await expect(exporter.png(() => null, 'Map')).rejects.toBeInstanceOf(NothingToExportError);
    expect(saved).toEqual([]);
  });

  it('downloads Markdown and JSON from the server with its file name', async () => {
    const download = vi.fn((_mapId: string, kind: string) =>
      of(file(kind === 'json' ? 'Roadmap.json' : 'Roadmap.md')),
    );
    const { exporter, saved } = setup({ download });

    expect(await exporter.text(MAP_ID, 'markdown')).toBe('Roadmap.md');
    expect(await exporter.text(MAP_ID, 'json')).toBe('Roadmap.json');
    expect(download).toHaveBeenCalledWith(MAP_ID, 'markdown');
    expect(saved.map((entry) => entry.filename)).toEqual(['Roadmap.md', 'Roadmap.json']);
  });

  it('passes server errors through', async () => {
    const error = new ApiError({ status: 403, reason: 'FORBIDDEN', title: 'x', detail: 'x' });
    const { exporter } = setup({ download: () => throwError(() => error) });
    await expect(exporter.text(MAP_ID, 'json')).rejects.toBe(error);
  });

  it('reads fonts once, and again after a failed attempt', async () => {
    let fail = true;
    const { exporter, preload } = setup({
      preload: () => (fail ? Promise.reject(new Error('offline')) : Promise.resolve()),
    });

    exporter.warmUp();
    await Promise.resolve();
    await Promise.resolve();
    fail = false;
    exporter.warmUp();
    exporter.warmUp();

    expect(preload).toHaveBeenCalledTimes(2);
  });
});

describe('fileNameFor', () => {
  it('makes a safe single file name', () => {
    expect(fileNameFor('Product roadmap', 'png')).toBe('Product roadmap.png');
    expect(fileNameFor('  a/b\\c:d*e?  ', 'md')).toBe('a b c d e.md');
    expect(fileNameFor('..hidden', 'png')).toBe('hidden.png');
    expect(fileNameFor('\u0000\u0007', 'json')).toBe('map.json');
    expect(fileNameFor('x'.repeat(300), 'png')).toHaveLength(124);
  });
});

describe('FileSaver', () => {
  it('clicks a hidden download link and revokes the URL later', () => {
    const create = vi.fn(() => 'blob:lattice/1');
    const revoke = vi.fn();
    const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: create });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revoke });
    vi.useFakeTimers();
    const clicks: HTMLAnchorElement[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicks.push(this);
    });
    try {
      TestBed.configureTestingModule({});
      TestBed.inject(FileSaver).save(new Blob(['x']), 'Map.png');

      expect(clicks).toHaveLength(1);
      expect(clicks[0]?.download).toBe('Map.png');
      expect(clicks[0]?.href).toBe('blob:lattice/1');
      expect(clicks[0]?.isConnected).toBe(false);
      expect(revoke).not.toHaveBeenCalled();
      vi.advanceTimersByTime(30_000);
      expect(revoke).toHaveBeenCalledWith('blob:lattice/1');
    } finally {
      click.mockRestore();
      vi.useRealTimers();
      for (const [name, descriptor] of [
        ['createObjectURL', originalCreate],
        ['revokeObjectURL', originalRevoke],
      ] as const) {
        if (descriptor) {
          Object.defineProperty(URL, name, descriptor);
        } else {
          Reflect.deleteProperty(URL, name);
        }
      }
    }
  });
});
