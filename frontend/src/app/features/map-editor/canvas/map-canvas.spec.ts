import { TestBed } from '@angular/core/testing';
import { fireEvent, render } from '@testing-library/angular';

import type { VisibleNode, VisibleTree } from '../store/map.store';
import {
  FRAME_SCHEDULER,
  type FrameScheduler,
  MapCanvas,
  NODES_ADDED_PER_FRAME,
} from './map-canvas';
import { buildScene, type Scene } from './scene';
import { approximateWidth, NodeTextMeasurer } from './text-measure';

/** The value, or a test failure when it is missing. */
function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error('Expected a value.');
  }
  return value;
}

const measurer = new NodeTextMeasurer(approximateWidth, 'Test');

function node(id: string, parentId: string | null, children: string[], depth: number): VisibleNode {
  return {
    id,
    parentId,
    children,
    text: `Node ${id}`,
    style: {},
    collapsed: id === 'c',
    hiddenChildren: id === 'c' ? 2 : 0,
    depth,
  };
}

function scene(): Scene {
  const tree: VisibleTree = {
    rootId: 'root',
    nodes: new Map([
      ['root', node('root', null, ['a', 'c'], 0)],
      ['a', node('a', 'root', ['b'], 1)],
      ['b', node('b', 'a', [], 2)],
      ['c', node('c', 'root', [], 1)],
    ]),
  };
  return buildScene(
    tree,
    [{ id: 'l1', sourceId: 'b', targetId: 'c', label: 'see also', version: 1 }],
    'horizontal',
    measurer.measure.bind(measurer),
  );
}

/** Runs queued frames on demand. */
class ManualFrames implements FrameScheduler {
  private queue = new Map<number, () => void>();
  private next = 1;

  request(callback: () => void): number {
    const id = this.next++;
    this.queue.set(id, callback);
    return id;
  }

  cancel(handle: unknown): void {
    this.queue.delete(handle as number);
  }

  flush(): void {
    const callbacks = [...this.queue.values()];
    this.queue.clear();
    for (const callback of callbacks) {
      callback();
    }
  }

  get pending(): number {
    return this.queue.size;
  }
}

/** A ResizeObserver whose callback the test triggers. */
class FakeResizeObserver {
  static last: FakeResizeObserver | null = null;
  disconnected = false;

  constructor(private readonly callback: ResizeObserverCallback) {
    FakeResizeObserver.last = this;
  }

  observe(): void {
    // Sizes are pushed by the test.
  }

  disconnect(): void {
    this.disconnected = true;
  }

  resize(width: number, height: number): void {
    this.callback(
      [{ contentRect: { width, height } } as ResizeObserverEntry],
      this as unknown as ResizeObserver,
    );
  }
}

async function setup(
  inputs: Partial<{
    scene: Scene | null;
    selection: ReadonlySet<string>;
    highlight: ReadonlySet<string>;
    editingNodeId: string | null;
  }> = {},
) {
  const frames = new ManualFrames();
  const handlers = {
    nodeClick: vi.fn(),
    nodeActivate: vi.fn(),
    nodePointerDown: vi.fn(),
    backgroundClick: vi.fn(),
    toggleCollapse: vi.fn(),
    pointerWorld: vi.fn(),
  };
  const view = await render(MapCanvas, {
    inputs: {
      scene: scene(),
      label: 'Roadmap map',
      themeCategory: 6,
      remoteMarks: [{ key: 'k1', nodeId: 'a', category: 3 }],
      cursors: [{ id: 'conn', name: 'Grace Hopper', category: 3, x: 10, y: 20 }],
      ...inputs,
    },
    on: handlers,
    providers: [{ provide: FRAME_SCHEDULER, useValue: frames }],
  });
  const canvas = view.fixture.componentInstance;
  const svg = present(view.container.querySelector('svg.surface'));
  return { ...view, canvas, svg, frames, handlers };
}

function nodeEl(container: Element, id: string): Element {
  const element = container.querySelector(`[data-node-id="${id}"]`);
  if (element === null) throw new Error(`node ${id} not rendered`);
  return element;
}

beforeEach(() => {
  FakeResizeObserver.last = null;
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('MapCanvas', () => {
  it('renders nodes, edges, cross-links, marks and cursors from the scene', async () => {
    const { container, fixture } = await setup({ selection: new Set(['b']) });
    const host = fixture.nativeElement as HTMLElement;

    expect(host.getAttribute('aria-label')).toBe('Roadmap map');
    expect(host.style.getPropertyValue('--map-accent')).toBe('var(--color-cat-6)');
    expect(host.getAttribute('tabindex')).toBe('0');
    expect(container.querySelectorAll('.node')).toHaveLength(4);
    // Three tree edges, drawn as one path per parent: root to a and c (depth 1), a to b (depth 2).
    const edges = Array.from(container.querySelectorAll('path.edge'));
    expect(edges.map((edge) => edge.getAttribute('data-depth'))).toEqual(['1', '2']);
    expect(edges.map((edge) => edge.getAttribute('d')?.match(/M/gu)?.length)).toEqual([2, 1]);
    expect(container.querySelectorAll('.link')).toHaveLength(1);
    expect(container.querySelector('.link')?.getAttribute('marker-end')).toMatch(
      /^url\('.*#lt-map-arrow-\d+'\)$/u,
    );
    expect(container.querySelector('.link-label')?.textContent).toContain('see also');
    expect(container.querySelectorAll('.mark')).toHaveLength(1);
    expect(nodeEl(container, 'b').classList.contains('is-selected')).toBe(true);
    expect(nodeEl(container, 'b').querySelector('.ring')).not.toBeNull();
    expect(nodeEl(container, 'root').textContent).toContain('Node root');
    expect(nodeEl(container, 'c').querySelector('.toggle.is-collapsed')?.textContent).toContain(
      '+2',
    );
    expect(container.querySelector('.cursor-name')?.textContent).toBe('Grace Hopper');
    expect(container.querySelector('.grid')).not.toBeNull();
  });

  it('calls out highlighted nodes and hides the text under the editor', async () => {
    const { container } = await setup({ highlight: new Set(['a']), editingNodeId: 'b' });
    expect(nodeEl(container, 'a').querySelector('.halo')).not.toBeNull();
    expect(nodeEl(container, 'b').classList.contains('is-editing')).toBe(true);
  });

  it('renders nothing for an empty scene', async () => {
    const { container, canvas } = await setup({ scene: null });
    expect(container.querySelectorAll('.node')).toHaveLength(0);
    expect(canvas.screenRectOf('a')).toBeNull();
    expect(canvas.centerOn('a')).toBe(false);
  });

  it('reports clicks on nodes, toggles and the background', async () => {
    const { container, svg, handlers } = await setup();

    fireEvent.click(present(nodeEl(container, 'a').querySelector('.box')));
    expect(handlers.nodeClick).toHaveBeenLastCalledWith({ nodeId: 'a', additive: false });
    fireEvent.click(present(nodeEl(container, 'a').querySelector('.box')), { shiftKey: true });
    expect(handlers.nodeClick).toHaveBeenLastCalledWith({ nodeId: 'a', additive: true });

    fireEvent.click(present(nodeEl(container, 'c').querySelector('.toggle')));
    expect(handlers.toggleCollapse).toHaveBeenCalledWith('c');

    fireEvent.dblClick(present(nodeEl(container, 'b').querySelector('.box')));
    expect(handlers.nodeActivate).toHaveBeenCalledWith('b');
    fireEvent.dblClick(present(nodeEl(container, 'c').querySelector('.toggle')));
    fireEvent.dblClick(svg);
    expect(handlers.nodeActivate).toHaveBeenCalledTimes(1);

    fireEvent.click(svg);
    expect(handlers.backgroundClick).toHaveBeenCalledTimes(1);
  });

  it('starts node drags without panning and ignores presses on toggles', async () => {
    const { container, canvas, handlers, frames } = await setup();
    const box = present(nodeEl(container, 'a').querySelector('.box'));

    fireEvent.pointerDown(box, { pointerId: 1, button: 0, clientX: 5, clientY: 5 });
    expect(handlers.nodePointerDown).toHaveBeenCalledTimes(1);
    expect(handlers.nodePointerDown.mock.calls[0]?.[0]).toMatchObject({ nodeId: 'a' });

    fireEvent.pointerDown(present(nodeEl(container, 'c').querySelector('.toggle')), {
      pointerId: 2,
      button: 0,
    });
    fireEvent.pointerMove(box, { pointerId: 2, clientX: 50, clientY: 50 });
    expect(frames.pending).toBe(0);
    expect(canvas.viewport()).toEqual({ x: 0, y: 0, k: 1 });
  });

  it('pans with a drag in one viewport update per frame and suppresses the click after it', async () => {
    const { svg, canvas, frames, handlers, fixture } = await setup();

    fireEvent.pointerDown(svg, { pointerId: 1, button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 12, clientY: 11 });
    expect(frames.pending).toBe(0);
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 30, clientY: 20 });
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 40, clientY: 30 });
    expect((fixture.nativeElement as HTMLElement).hasAttribute('data-panning')).toBe(true);
    expect(frames.pending).toBe(1);
    expect(canvas.viewport()).toEqual({ x: 0, y: 0, k: 1 });

    frames.flush();
    expect(canvas.viewport()).toEqual({ x: 28, y: 19, k: 1 });
    await fixture.whenStable();
    expect(svg.querySelector('g.world')?.getAttribute('transform')).toBe(
      'translate(28.00 19.00) scale(1.0000)',
    );
    expect(svg.querySelector('pattern')?.getAttribute('patternTransform')).toBe(
      'translate(28.00 19.00) scale(1.0000)',
    );
    // The on-screen grid layer moves by the pan modulo one 24 px cell.
    const layer = present(
      (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('.grid-layer'),
    );
    expect(layer.style.transform).toBe('translate(4px, 19px)');
    expect(layer.style.getPropertyValue('--grid-cell')).toBe('24.000px');
    // While the background is dragged the world point under the pointer does not change, so
    // the moves after the drag began report nothing new.
    expect(handlers.pointerWorld).toHaveBeenCalledTimes(2);

    fireEvent.pointerUp(svg, { pointerId: 1 });
    fireEvent.click(svg);
    expect(handlers.backgroundClick).not.toHaveBeenCalled();
    fireEvent.click(svg);
    expect(handlers.backgroundClick).toHaveBeenCalledTimes(1);
    expect(handlers.pointerWorld).toHaveBeenCalled();

    fireEvent.pointerUp(svg, { pointerId: 9 });
    fireEvent.pointerLeave(svg, { pointerId: 1 });
    expect(handlers.pointerWorld).toHaveBeenLastCalledWith(null);
  });

  it('zooms around the cursor with the wheel and pinches with two pointers', async () => {
    const { svg, canvas, frames } = await setup();

    fireEvent.wheel(svg, { deltaY: -100, clientX: 100, clientY: 50 });
    fireEvent.wheel(svg, { deltaY: -3, deltaMode: 1, clientX: 100, clientY: 50 });
    frames.flush();
    const zoomed = canvas.viewport();
    expect(zoomed.k).toBeGreaterThan(1);
    // The world point under the cursor stays put.
    expect((100 - zoomed.x) / zoomed.k).toBeCloseTo(100);

    fireEvent.wheel(svg, { deltaY: 1, deltaMode: 2, ctrlKey: true, clientX: 0, clientY: 0 });
    frames.flush();
    expect(canvas.viewport().k).toBeLessThan(zoomed.k);

    const before = canvas.viewport().k;
    fireEvent.pointerDown(svg, {
      pointerId: 1,
      button: 0,
      pointerType: 'touch',
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerDown(svg, {
      pointerId: 2,
      button: 0,
      pointerType: 'touch',
      clientX: 100,
      clientY: 0,
    });
    fireEvent.pointerMove(svg, { pointerId: 2, pointerType: 'touch', clientX: 200, clientY: 0 });
    frames.flush();
    expect(canvas.viewport().k).toBeCloseTo(before * 2);

    fireEvent.pointerUp(svg, { pointerId: 2, pointerType: 'touch' });
    fireEvent.pointerMove(svg, { pointerId: 1, pointerType: 'touch', clientX: 10, clientY: 10 });
    frames.flush();
    fireEvent.pointerUp(svg, { pointerId: 1, pointerType: 'touch' });
    fireEvent.pointerDown(svg, { pointerId: 3, button: 2 });
    fireEvent.pointerDown(svg, { pointerId: 4, button: 1 });
    fireEvent.pointerUp(svg, { pointerId: 4 });
  });

  it('fits, centres and zooms once the size is known, and culls to the viewport', async () => {
    const { canvas, container, fixture } = await setup();
    const data = scene();

    canvas.fit();
    expect(canvas.viewport()).toEqual({ x: 0, y: 0, k: 1 });

    FakeResizeObserver.last?.resize(800, 600);
    const fitted = canvas.viewport();
    expect(fitted.k).toBeLessThanOrEqual(1);
    expect(canvas.size()).toEqual({ width: 800, height: 600 });

    canvas.zoomTo(2);
    expect(canvas.viewport().k).toBeCloseTo(2);
    expect(canvas.zoomPercent()).toBe(200);
    await fixture.whenStable();
    expect(container.querySelector('g.world')?.getAttribute('transform')).toMatch(
      / scale\(2\.0000\)$/u,
    );
    canvas.zoomBy(0.5);
    expect(canvas.viewport().k).toBeCloseTo(1);

    expect(canvas.centerOn('b')).toBe(true);
    const rect = data.rects.get('b');
    const screen = canvas.screenRectOf('b');
    if (rect === undefined || screen === null) throw new Error('missing');
    expect(screen.x + screen.w / 2).toBeCloseTo(400);
    expect(screen.y + screen.h / 2).toBeCloseTo(300);
    expect(canvas.clientToWorld(400, 300).x).toBeCloseTo(rect.x + rect.w / 2);

    // Far away from everything: nothing is rendered, and text is dropped below 0.35x.
    canvas.zoomTo(0.2);
    fixture.detectChanges();
    expect(container.querySelector('.label')).toBeNull();
    expect(container.querySelector('.lod')).not.toBeNull();
    expect(container.querySelector('.grid')).toBeNull();

    canvas.zoomTo(1);
    canvas.centerOn('root');
    for (let step = 0; step < 4; step += 1) {
      canvas.zoomBy(1);
    }
    FakeResizeObserver.last?.resize(400, 300);
    expect(canvas.size()).toEqual({ width: 400, height: 300 });
    FakeResizeObserver.last?.resize(400, 300);

    expect(canvas.svgElement()).toBeInstanceOf(SVGSVGElement);
  });

  it('opens large maps at a readable zoom around the focus node', async () => {
    const { canvas } = await setup();
    canvas.fit(4, 'root');
    FakeResizeObserver.last?.resize(300, 200);
    expect(canvas.viewport().k).toBe(4);
    const root = canvas.screenRectOf('root');
    expect((root?.x ?? 0) + (root?.w ?? 0) / 2).toBeCloseTo(150);

    canvas.fit(4, 'missing');
    expect(canvas.viewport().k).toBeLessThan(4);
  });

  it('culls nodes outside the viewport', async () => {
    const { canvas, container, fixture } = await setup();
    FakeResizeObserver.last?.resize(200, 200);
    canvas.zoomTo(1);
    // Move the world far to the right: no node intersects.
    for (let step = 0; step < 3; step += 1) {
      canvas.centerOn('root');
    }
    fixture.detectChanges();
    const total = container.querySelectorAll('.node').length;
    expect(total).toBeGreaterThan(0);

    const scrolled = canvas.viewport();
    (canvas as unknown as { viewportSignal: { set(v: unknown): void } }).viewportSignal.set({
      ...scrolled,
      x: scrolled.x + 100_000,
    });
    fixture.detectChanges();
    expect(container.querySelectorAll('.node')).toHaveLength(0);
    expect(container.querySelectorAll('.cursor')).toHaveLength(0);
  });

  it('adds many newly culled-in nodes over several frames, those on screen first', async () => {
    const leaves = Array.from({ length: 80 }, (_, index) => `n${String(index)}`);
    const tree: VisibleTree = {
      rootId: 'root',
      nodes: new Map([
        ['root', { ...node('root', null, leaves, 0), collapsed: false, hiddenChildren: 0 }],
        ...leaves.map((id): [string, VisibleNode] => [id, node(id, 'root', [], 1)]),
      ]),
    };
    const big = buildScene(tree, [], 'horizontal', measurer.measure.bind(measurer));
    const { canvas, container, fixture, frames } = await setup({ scene: big });
    const count = (): number => container.querySelectorAll('g.node').length;
    // The first render of a scene shows every culled node at once.
    expect(count()).toBe(81);

    FakeResizeObserver.last?.resize(4000, 4000);
    canvas.zoomTo(0.1);
    canvas.centerOn('root');
    const home = canvas.viewport();
    const away = { ...home, x: home.x + 100_000 };
    const viewport = (canvas as unknown as { viewportSignal: { set(v: unknown): void } })
      .viewportSignal;
    viewport.set(away);
    await fixture.whenStable();
    expect(count()).toBe(0);

    // Back home: 81 nodes are culled in again, at most NODES_ADDED_PER_FRAME per frame.
    viewport.set(home);
    await fixture.whenStable();
    expect(count()).toBe(NODES_ADDED_PER_FRAME);
    expect(frames.pending).toBe(1);
    frames.flush();
    await fixture.whenStable();
    expect(count()).toBe(NODES_ADDED_PER_FRAME * 2);
    frames.flush();
    await fixture.whenStable();
    expect(count()).toBe(81);
    expect(frames.pending).toBe(0);
  });

  it('disconnects the size observer and cancels a queued frame on destroy', async () => {
    const { svg, frames, fixture } = await setup();
    fireEvent.wheel(svg, { deltaY: -10, clientX: 0, clientY: 0 });
    expect(frames.pending).toBe(1);
    fixture.destroy();
    expect(frames.pending).toBe(0);
    expect(FakeResizeObserver.last?.disconnected).toBe(true);
    TestBed.resetTestingModule();
  });
});
