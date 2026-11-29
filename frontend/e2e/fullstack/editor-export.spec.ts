import { readFile } from 'node:fs/promises';

import { type Download, type Page } from '@playwright/test';

import { disposeAll, getSnapshot } from './support/api';
import { canvasHost, expectCanvasNodes, openEditor, snapshotNodes } from './support/editor';
import { expect, test } from './support/fixtures';
import { type Rgba, colourDistance, pngSize, samplePng, showPng } from './support/png';
import { SAMPLE_OUTLINE, sharedMap } from './support/seed';

/** A fixed title, so the root text and therefore the exported image are the same on every run. */
const EXPORT_TITLE = 'Export sample';

async function exportAs(page: Page, format: 'Image' | 'Markdown' | 'JSON'): Promise<Download> {
  await canvasHost(page).focus();
  await page.keyboard.press('ControlOrMeta+e');
  const dialog = page.getByRole('dialog', { name: 'Export map' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('radio', { name: new RegExp(`^${format}`, 'u') }).check();
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Export', exact: true }).click();
  const file = await download;
  await expect(dialog).toBeHidden();
  return file;
}

async function bytesOf(download: Download): Promise<Buffer> {
  return readFile(await download.path());
}

test('Markdown and JSON exports download the whole map', async ({ page, mailbox, address }) => {
  const { owner, editor, slug, title, map, id } = await sharedMap(mailbox, address);
  await openEditor(page, owner.account, slug, map.id, title);
  const snapshot = await getSnapshot(owner, map.id);
  await expectCanvasNodes(page, snapshotNodes(snapshot));

  const markdown = await exportAs(page, 'Markdown');
  expect(markdown.suggestedFilename()).toMatch(/\.md$/u);
  const text = (await bytesOf(markdown)).toString('utf8');
  expect(text.split('\n').slice(0, 9)).toEqual([
    `# ${title}`,
    '',
    `- ${title}`,
    '  - Research',
    '    - Interviews',
    '    - Surveys',
    '    - Analytics',
    '  - Design',
    '    - Wireframes',
  ]);
  expect(text).toContain('      - Usability test\n  - Launch\n');

  const json = await exportAs(page, 'JSON');
  expect(json.suggestedFilename()).toMatch(/\.json$/u);
  const document = JSON.parse((await bytesOf(json)).toString('utf8')) as {
    map_id: string;
    title: string;
    version: number;
    nodes: { id: string; text: string }[];
  };
  expect(document.map_id).toBe(map.id);
  expect(document.title).toBe(title);
  expect(document.version).toBe(snapshot.version);
  expect(Object.fromEntries(document.nodes.map((row) => [row.id, row.text]))).toEqual(
    Object.fromEntries(snapshot.nodes.map((row) => [row.id, row.text])),
  );
  expect(document.nodes.map((row) => row.id)).toContain(id('Usability test'));
  await disposeAll(owner, editor);
});

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Node boxes in world units, and a mapping from world units to page (CSS pixel) coordinates. */
async function worldGeometry(page: Page): Promise<{
  nodes: Record<string, Box>;
  toPage: (point: { x: number; y: number }) => { x: number; y: number };
}> {
  const { nodes, matrix } = await page.locator('app-map-canvas svg.surface').evaluate((svg) => {
    const world = svg.querySelector<SVGGraphicsElement>('g.world');
    const ctm = world?.getScreenCTM();
    if (!world || !ctm) {
      throw new Error('No world group');
    }
    const boxes: Record<string, { x: number; y: number; w: number; h: number }> = {};
    for (const group of svg.querySelectorAll<SVGGElement>('g.node[data-node-id]')) {
      const rect = group.querySelector<SVGRectElement>('rect.box');
      const shift = group.transform.baseVal.consolidate()?.matrix;
      if (rect && shift) {
        const box = rect.getBBox();
        boxes[group.dataset['nodeId'] ?? ''] = {
          x: box.x + shift.e,
          y: box.y + shift.f,
          w: box.width,
          h: box.height,
        };
      }
    }
    return {
      nodes: boxes,
      matrix: { a: ctm.a, b: ctm.b, c: ctm.c, d: ctm.d, e: ctm.e, f: ctm.f },
    };
  });
  return {
    nodes,
    toPage: ({ x, y }) => ({
      x: matrix.a * x + matrix.c * y + matrix.e,
      y: matrix.b * x + matrix.d * y + matrix.f,
    }),
  };
}

/** World units the export adds around the map (the PNG exporter's default padding). */
const EXPORT_PADDING = 32;
const EXPORT_SCALE = 2;

test('the PNG export is a valid image of the whole map that matches the screen', async ({
  page,
  openContext,
  mailbox,
  address,
}) => {
  const { owner, editor, slug, title, map, id } = await sharedMap(
    mailbox,
    address,
    SAMPLE_OUTLINE,
    EXPORT_TITLE,
  );
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await openEditor(page, owner.account, slug, map.id, title);
  await expectCanvasNodes(page, snapshotNodes(await getSnapshot(owner, map.id)));

  const frame = await page.locator('app-map-canvas svg.surface').boundingBox();
  if (!frame) {
    throw new Error('The canvas has no box');
  }
  const { nodes, toPage } = await worldGeometry(page);
  const boxes = Object.values(nodes);
  const left = Math.min(...boxes.map((box) => box.x));
  const top = Math.min(...boxes.map((box) => box.y));
  const right = Math.max(...boxes.map((box) => box.x + box.w));
  const bottom = Math.max(...boxes.map((box) => box.y + box.h));
  // What the screen shows, captured before the dialog covers it.
  const screen = await page.screenshot({ clip: frame });

  const download = await exportAs(page, 'Image');
  expect(download.suggestedFilename()).toBe(`${EXPORT_TITLE}.png`);
  const bytes = await bytesOf(download);
  const size = pngSize(bytes);
  // The whole map (every node, whatever is scrolled into view) plus padding, at 2x.
  const width = (right - left + 2 * EXPORT_PADDING) * EXPORT_SCALE;
  const height = (bottom - top + 2 * EXPORT_PADDING) * EXPORT_SCALE;
  expect(
    Math.abs(size.width - width),
    `width ${String(size.width)} vs ${String(width)}`,
  ).toBeLessThanOrEqual(2);
  expect(
    Math.abs(size.height - height),
    `height ${String(size.height)} vs ${String(height)}`,
  ).toBeLessThanOrEqual(2);

  const toPng = ({ x, y }: { x: number; y: number }): { x: number; y: number } => ({
    x: (x - left + EXPORT_PADDING) * EXPORT_SCALE,
    y: (y - top + EXPORT_PADDING) * EXPORT_SCALE,
  });
  const toScreen = (point: { x: number; y: number }): { x: number; y: number } => {
    const onPage = toPage(point);
    return { x: onPage.x - frame.x, y: onPage.y - frame.y };
  };
  // Inside the root and each first-level node, just below the top border, away from the text.
  const inside = ['root', 'Research', 'Design', 'Launch'].map((text) => {
    const box = nodes[id(text)];
    if (!box) {
      throw new Error(`${text} is not drawn`);
    }
    return { x: box.x + box.w / 2, y: box.y + 4 };
  });
  // Empty canvas in the padding, one spot near each corner.
  const outside = [
    { x: left - EXPORT_PADDING / 2, y: top - EXPORT_PADDING / 2 },
    { x: right + EXPORT_PADDING / 2, y: top - EXPORT_PADDING / 2 },
    { x: left - EXPORT_PADDING / 2, y: bottom + EXPORT_PADDING / 2 },
    { x: right + EXPORT_PADDING / 2, y: bottom + EXPORT_PADDING / 2 },
  ];
  const spots = [...inside, ...outside];
  for (const spot of spots.map(toScreen)) {
    expect(spot.x >= 0 && spot.y >= 0 && spot.x < frame.width && spot.y < frame.height).toBe(true);
  }

  const decoder = await (await openContext()).newPage();
  const exported = await samplePng(decoder, bytes, spots.map(toPng));
  expect({ width: exported.width, height: exported.height }).toEqual(size);
  const shown = await samplePng(decoder, screen, spots.map(toScreen));
  const matches = exported.pixels.map((pixel: Rgba, index) => {
    const expected = shown.pixels[index] ?? [0, 0, 0, 0];
    expect(pixel[3], `opaque pixel ${String(index)}`).toBe(255);
    return colourDistance(pixel, expected) <= 12;
  });
  const describe = exported.pixels.map(
    (pixel, index) => `${pixel.join(',')} vs ${(shown.pixels[index] ?? []).join(',')}`,
  );
  // Node fills must all match; a background spot may land on a grid dot, so three of four do.
  expect(matches.slice(0, inside.length), describe.join(' | ')).toEqual(inside.map(() => true));
  expect(
    matches.slice(inside.length).filter(Boolean).length,
    describe.join(' | '),
  ).toBeGreaterThanOrEqual(3);
  // The root and the background differ, so the samples are not one flat colour.
  const [rootPixel] = exported.pixels;
  const background = exported.pixels[inside.length];
  expect(rootPixel && background && colourDistance(rootPixel, background)).toBeGreaterThan(12);

  // Visual comparison of the whole image, shown downscaled so the comparison is about layout,
  // colours and shapes rather than glyph rasterisation (which differs slightly per platform).
  await showPng(decoder, bytes, { width: 360, height: 160 });
  await expect(decoder.locator('#png')).toHaveScreenshot('editor-export-map.png', {
    maxDiffPixelRatio: 0.02,
  });
  await disposeAll(owner, editor);
});
