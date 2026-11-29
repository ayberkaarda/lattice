/**
 * Draws a standalone SVG document onto a canvas and encodes it as PNG. Framework-free so the
 * browser-mode suite can run it in headless Chromium.
 */

/** Pixel ratio of exported images (spec 5.6: 2x DPR). */
export const EXPORT_SCALE = 2;
/** Largest canvas side Chromium, Firefox and Safari all accept. */
export const MAX_CANVAS_SIDE = 16_384;
/** Largest canvas area accepted everywhere (Safari's limit). */
export const MAX_CANVAS_AREA = 16_777_216;

export interface RasterSize {
  readonly width: number;
  readonly height: number;
  /** The ratio actually used; below the requested one when the canvas would be too large. */
  readonly scale: number;
}

/** Canvas size for a frame, lowering the ratio when a browser canvas limit would be exceeded. */
export function rasterSize(width: number, height: number, scale = EXPORT_SCALE): RasterSize {
  const safeWidth = Math.max(1, width);
  const safeHeight = Math.max(1, height);
  let ratio = scale;
  ratio = Math.min(ratio, MAX_CANVAS_SIDE / safeWidth, MAX_CANVAS_SIDE / safeHeight);
  ratio = Math.min(ratio, Math.sqrt(MAX_CANVAS_AREA / (safeWidth * safeHeight)));
  return {
    width: Math.max(1, Math.floor(safeWidth * ratio)),
    height: Math.max(1, Math.floor(safeHeight * ratio)),
    scale: ratio,
  };
}

/** Longest wait for the browser to decode the SVG image. */
export const IMAGE_TIMEOUT_MS = 20_000;

export interface RasterizeOptions {
  /** Longest wait for decoding; defaults to {@link IMAGE_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
}

function loadImage(url: string, timeoutMs: number): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    const timer = setTimeout(() => {
      image.onload = null;
      image.onerror = null;
      image.removeAttribute('src');
      reject(new Error('The map image took too long to draw.'));
    }, timeoutMs);
    image.decoding = 'async';
    image.onload = () => {
      clearTimeout(timer);
      resolve(image);
    };
    image.onerror = () => {
      clearTimeout(timer);
      reject(new Error('The map image could not be drawn.'));
    };
    image.src = url;
  });
}

function encode(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob === null) {
        reject(new Error('The PNG could not be encoded.'));
      } else {
        resolve(blob);
      }
    }, 'image/png');
  });
}

/**
 * Renders `markup` (a standalone SVG of `width` x `height` CSS pixels) into a PNG at `scale`.
 * The SVG is loaded from a same-origin blob URL, so the canvas is never tainted.
 */
export async function rasterizeSvg(
  markup: string,
  width: number,
  height: number,
  scale = EXPORT_SCALE,
  options: RasterizeOptions = {},
): Promise<Blob> {
  const size = rasterSize(width, height, scale);
  const url = URL.createObjectURL(new Blob([markup], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const image = await loadImage(url, options.timeoutMs ?? IMAGE_TIMEOUT_MS);
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext('2d');
    if (context === null) {
      throw new Error('A 2D canvas is not available.');
    }
    context.drawImage(image, 0, 0, size.width, size.height);
    return await encode(canvas);
  } finally {
    URL.revokeObjectURL(url);
  }
}
