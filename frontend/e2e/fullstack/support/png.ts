import { type Page } from '@playwright/test';

/** Width and height from the IHDR chunk; throws unless the bytes start with the PNG signature. */
export function pngSize(bytes: Buffer): { width: number; height: number } {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(signature)) {
    throw new Error('Not a PNG file');
  }
  if (bytes.subarray(12, 16).toString('ascii') !== 'IHDR') {
    throw new Error('PNG without an IHDR chunk first');
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

export type Rgba = [number, number, number, number];

/**
 * Decodes a PNG with the browser's own decoder (a full decode, so a corrupt file fails here)
 * and returns the colour of each requested pixel. `page` must be a blank page without a
 * content security policy, for example a fresh page of an extra context.
 */
export async function samplePng(
  page: Page,
  bytes: Buffer,
  points: readonly { x: number; y: number }[],
): Promise<{ width: number; height: number; pixels: Rgba[] }> {
  return page.evaluate(
    async ({ base64, points }) => {
      const binary = atob(base64);
      const data = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        data[index] = binary.charCodeAt(index);
      }
      const bitmap = await createImageBitmap(new Blob([data], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      if (!context) {
        throw new Error('No 2D context');
      }
      context.drawImage(bitmap, 0, 0);
      const pixels = points.map(({ x, y }) => {
        const [r, g, b, a] = context.getImageData(Math.round(x), Math.round(y), 1, 1).data;
        return [r ?? 0, g ?? 0, b ?? 0, a ?? 0] as [number, number, number, number];
      });
      return { width: bitmap.width, height: bitmap.height, pixels };
    },
    { base64: bytes.toString('base64'), points },
  );
}

/** The largest per-channel difference between two colours. */
export function colourDistance(a: Rgba, b: Rgba): number {
  return Math.max(...a.map((value, index) => Math.abs(value - (b[index] ?? 0))));
}

/**
 * Shows a PNG scaled into a fixed box on a blank page, for a screenshot comparison. The box keeps
 * the screenshot size fixed even when text measurement (and so the map's extent) differs by a
 * pixel between platforms.
 */
export async function showPng(
  page: Page,
  bytes: Buffer,
  box: { width: number; height: number },
): Promise<void> {
  await page.setContent(
    `<!doctype html><body style="margin:0;background:#fff">` +
      `<img id="png" alt="" style="display:block;width:${String(box.width)}px;height:${String(box.height)}px;object-fit:contain" ` +
      `src="data:image/png;base64,${bytes.toString('base64')}"></body>`,
  );
  await page.locator('#png').evaluate((image: HTMLImageElement) => image.decode());
}
