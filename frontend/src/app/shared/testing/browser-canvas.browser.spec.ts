import { describe, expect, it } from 'vitest';

const FONT_URL = new URL(
  '../../../styles/fonts/atkinson-hyperlegible-next-latin-wght-normal.woff2',
  import.meta.url,
).href;

describe('browser canvas', () => {
  it('measures text with the bundled font and exports a PNG', async () => {
    const face = new FontFace('Atkinson Hyperlegible Next', `url(${FONT_URL})`, {
      weight: '200 800',
    });
    document.fonts.add(await face.load());
    await document.fonts.ready;

    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 60;
    const ctx = canvas.getContext('2d');
    expect(ctx).not.toBeNull();
    if (!ctx) return;

    ctx.font = '16px "Atkinson Hyperlegible Next"';
    const short = ctx.measureText('Lattice').width;
    const long = ctx.measureText('Lattice map editor').width;
    expect(short).toBeGreaterThan(0);
    expect(long).toBeGreaterThan(short);

    ctx.fillStyle = '#123456';
    ctx.fillRect(0, 0, 200, 60);
    ctx.fillStyle = '#ffffff';
    ctx.fillText('Lattice', 10, 30);

    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, 'image/png');
    });
    if (!blob) throw new Error('toBlob returned null');
    expect(blob.type).toBe('image/png');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });
});
