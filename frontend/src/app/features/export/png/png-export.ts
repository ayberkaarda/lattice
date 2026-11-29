import { EXPORT_SCALE, rasterizeSvg } from './rasterize';
import { type PngSource, type SnapshotOptions, snapshotSvg } from './svg-snapshot';

export interface PngExportOptions extends SnapshotOptions {
  /** Pixel ratio; defaults to 2. Lowered automatically for very large maps. */
  readonly scale?: number;
  /** Longest wait for the browser to decode the image; see `IMAGE_TIMEOUT_MS`. */
  readonly imageTimeoutMs?: number;
}

/**
 * The PNG pipeline of spec 5.6: serialize the SVG with inlined computed styles and embedded
 * fonts, draw it onto a canvas at 2x and encode it. It needs no network once the fonts were
 * read (see `preloadExportFonts`), so it works offline from the loaded map. Font reads and
 * image decoding have deadlines, so a stalled step fails or falls back instead of hanging.
 */
export async function exportPng(source: PngSource, options: PngExportOptions = {}): Promise<Blob> {
  const snapshot = await snapshotSvg(source, options);
  return rasterizeSvg(
    snapshot.markup,
    snapshot.width,
    snapshot.height,
    options.scale ?? EXPORT_SCALE,
    options.imageTimeoutMs === undefined ? {} : { timeoutMs: options.imageTimeoutMs },
  );
}
