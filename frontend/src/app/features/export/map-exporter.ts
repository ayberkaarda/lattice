import { inject, Injectable, InjectionToken } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import type { ExportKind } from '../../core/http/api-schema';
import { ExportsApi } from '../../core/http/exports-api';
import { fileNameFor, FileSaver } from './file-saver';
import { exportPng } from './png/png-export';
import { preloadExportFonts, type PngSource } from './png/svg-snapshot';

/** The formats offered by the export dialog. */
export type ExportFormat = 'png' | ExportKind;

/**
 * Supplies the SVG to export when the user confirms. It may be async, so the page can render
 * a frame without viewport culling first; null means there is nothing to export yet.
 */
export type PngSourceProvider = () => PngSource | null | Promise<PngSource | null>;

/** The PNG pipeline; replaceable in tests (jsdom has no canvas). */
export const PNG_RENDERER = new InjectionToken<(source: PngSource) => Promise<Blob>>(
  'PNG_RENDERER',
  { providedIn: 'root', factory: () => (source) => exportPng(source) },
);

/** Reads the document's font files for later offline exports; replaceable in tests. */
export const EXPORT_FONT_PRELOADER = new InjectionToken<() => Promise<void>>(
  'EXPORT_FONT_PRELOADER',
  { providedIn: 'root', factory: () => () => preloadExportFonts() },
);

/** Thrown when the page has no SVG to export. */
export class NothingToExportError extends Error {
  constructor() {
    super('There is no map image to export.');
    this.name = 'NothingToExportError';
  }
}

/**
 * Produces and downloads exports (spec 5.6). Markdown and JSON come from the server and always
 * hold the complete tree; PNG is drawn in the browser from the SVG the user sees, honouring
 * their collapsed branches, and needs no connection.
 */
@Injectable({ providedIn: 'root' })
export class MapExporter {
  private readonly api = inject(ExportsApi);
  private readonly saver = inject(FileSaver);
  private readonly render = inject(PNG_RENDERER);
  private readonly preloader = inject(EXPORT_FONT_PRELOADER);
  private fontsRequested = false;

  /** Starts reading font files once, so a PNG made after going offline keeps its fonts. */
  warmUp(): void {
    if (this.fontsRequested) {
      return;
    }
    this.fontsRequested = true;
    this.preloader().catch(() => {
      this.fontsRequested = false;
    });
  }

  /** Builds the PNG and downloads it; resolves to the file name. */
  async png(provider: PngSourceProvider, mapTitle: string): Promise<string> {
    const source = await provider();
    if (source === null) {
      throw new NothingToExportError();
    }
    const blob = await this.render(source);
    const filename = fileNameFor(mapTitle, 'png');
    this.saver.save(blob, filename);
    return filename;
  }

  /** Fetches the Markdown or JSON export and downloads it; resolves to the file name. */
  async text(mapId: string, kind: ExportKind): Promise<string> {
    const file = await firstValueFrom(this.api.download(mapId, kind));
    this.saver.save(file.blob, file.filename);
    return file.filename;
  }
}
