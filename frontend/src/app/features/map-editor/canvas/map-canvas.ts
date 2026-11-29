import { DOCUMENT } from '@angular/common';
import {
  afterNextRender,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  InjectionToken,
  input,
  output,
  type Signal,
  signal,
  viewChild,
} from '@angular/core';

import { uniqueId } from '../../../shared/id';
import type { Category } from '../../../shared/ui';
import type { Rect } from '../layout/layout-tree';
import { cull, type CullingResult } from './culling';
import type { Scene, SceneEdge, SceneLink, SceneNode } from './scene';
import {
  centerOn,
  clampZoom,
  fitToContent,
  pan,
  type Point,
  screenToWorld,
  type Size,
  type Viewport,
  viewportRect,
  zoomAt,
} from './viewport';

/** Frame scheduling, injectable so tests can run frames synchronously. */
export interface FrameScheduler {
  request(callback: () => void): unknown;
  cancel(handle: unknown): void;
}

export const FRAME_SCHEDULER = new InjectionToken<FrameScheduler>('FRAME_SCHEDULER', {
  providedIn: 'root',
  factory: () => {
    const view = inject(DOCUMENT).defaultView;
    if (view?.requestAnimationFrame === undefined) {
      return {
        request: (callback) => setTimeout(callback, 16),
        cancel: (handle) => {
          clearTimeout(handle as ReturnType<typeof setTimeout>);
        },
      };
    }
    return {
      request: (callback) => view.requestAnimationFrame(callback),
      cancel: (handle) => {
        view.cancelAnimationFrame(handle as number);
      },
    };
  },
});

/** Another person's selection, drawn as an outline in their colour. */
export interface RemoteMark {
  readonly key: string;
  readonly nodeId: string;
  readonly category: Category;
}

/** Another person's pointer, in world coordinates. */
export interface RemoteCursor {
  readonly id: string;
  readonly name: string;
  readonly category: Category;
  readonly x: number;
  readonly y: number;
}

/** Where a dragged node would land: as a child of `nodeId`, or as its sibling before or after. */
export interface DropTarget {
  readonly nodeId: string;
  readonly zone: 'before' | 'after' | 'child';
  /** False for a drop the editor refuses (onto the node itself or its own branch). */
  readonly valid: boolean;
}

/** A cross-link being drawn from `sourceId` to a point in world coordinates. */
export interface LinkDraft {
  readonly sourceId: string;
  readonly x: number;
  readonly y: number;
}

/** The label that follows the pointer while a node is dragged, in world coordinates. */
export interface DragGhost {
  readonly text: string;
  readonly x: number;
  readonly y: number;
}

/** CSS colour of a palette hue (`--color-cat-N`); the hue is a validated number. */
export function catColor(category: Category, suffix: '' | '-on' | '-soft' = ''): string {
  return `var(--color-cat-${String(category)}${suffix})`;
}

export interface NodeClick {
  readonly nodeId: string;
  /** Shift, Ctrl or Cmd was held: add to or remove from the selection. */
  readonly additive: boolean;
}

export interface NodePointer {
  readonly nodeId: string;
  readonly event: PointerEvent;
}

/** World units of margin around the viewport, at zoom 1, kept rendered for smooth panning. */
const CULL_MARGIN = 240;
/** Screen pixels a press may travel and still count as a click. */
const CLICK_SLOP = 4;
const FIT_PADDING = 56;
const GRID_MIN_ZOOM = 0.45;
const WHEEL_LINE = 16;
const EMPTY_CULL: CullingResult = { nodeIds: [], edgeIds: [], showText: true };

function sameCull(a: CullingResult, b: CullingResult): boolean {
  return (
    a.showText === b.showText && sameIds(a.nodeIds, b.nodeIds) && sameIds(a.edgeIds, b.edgeIds)
  );
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) {
      return false;
    }
  }
  return true;
}

function closestId(target: EventTarget | null, attribute: string): string | null {
  if (!(target instanceof Element)) {
    return null;
  }
  return target.closest(`[${attribute}]`)?.getAttribute(attribute) ?? null;
}

type Gesture =
  | { readonly kind: 'pan'; readonly start: Point; moved: boolean }
  | { readonly kind: 'pinch'; distance: number; middle: Point };

/**
 * The map surface (spec 5.4): one `<svg>` whose world group carries the pan/zoom transform.
 * Only nodes, edges and links that intersect the viewport (plus a margin) are rendered, and
 * below 0.35x zoom node text is replaced by a quiet bar. Pointer input pans (drag on the
 * background, two-finger pinch) and zooms (wheel, pinch) with one viewport update per frame.
 *
 * The SVG is presentational (`aria-hidden`); the accessible outline tree is the structured
 * path through the map. The host is focusable so keyboard shortcuts can attach to it.
 */
@Component({
  selector: 'app-map-canvas',
  templateUrl: './map-canvas.html',
  styleUrl: './map-canvas.css',
  host: {
    tabindex: '0',
    role: 'group',
    '[attr.aria-roledescription]': 'roleDescription',
    '[attr.aria-label]': 'label()',
    '[attr.data-panning]': 'panning() ? "" : null',
    '[attr.data-link-mode]': 'linkMode() ? "" : null',
    '[attr.data-exporting]': 'cullingEnabled() ? null : ""',
    '[style.--map-accent]': 'accent()?.solid',
    '[style.--map-accent-on]': 'accent()?.on',
    '[style.--map-accent-soft]': 'accent()?.soft',
  },
})
export class MapCanvas {
  private readonly frames = inject(FRAME_SCHEDULER);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly location = inject(DOCUMENT).location;

  /** Render geometry; null while the map is loading. */
  readonly scene = input<Scene | null>(null);
  readonly selection = input<ReadonlySet<string>>(new Set());
  readonly remoteMarks = input<readonly RemoteMark[]>([]);
  readonly cursors = input<readonly RemoteCursor[]>([]);
  /** Nodes to call out (for example the ones a history entry touched). */
  readonly highlight = input<ReadonlySet<string>>(new Set());
  /** The node under the text editor overlay; its SVG text is hidden meanwhile. */
  readonly editingNodeId = input<string | null>(null);
  /** Palette hue of the map theme, or null for the app accent. */
  readonly themeCategory = input<Category | null>(null);
  readonly label = input('');
  /** The node being dragged (drawn faded). */
  readonly draggingId = input<string | null>(null);
  readonly dropTarget = input<DropTarget | null>(null);
  readonly dragGhost = input<DragGhost | null>(null);
  readonly linkDraft = input<LinkDraft | null>(null);
  /** Shows a crosshair while the next click picks a link target. */
  readonly linkMode = input(false);
  /**
   * When false every node is rendered and editing aids are hidden (for PNG export, which can only
   * draw what is in the DOM).
   */
  readonly cullingEnabled = input(true);

  readonly nodeClick = output<NodeClick>();
  /** Double click on a node (start editing). */
  readonly nodeActivate = output<string>();
  /** Primary-button press on a node (the start of a drag). */
  readonly nodePointerDown = output<NodePointer>();
  readonly backgroundClick = output();
  readonly toggleCollapse = output<string>();
  /** Pointer position in world coordinates; null when it left the canvas. */
  readonly pointerWorld = output<Point | null>();

  private readonly viewportSignal = signal<Viewport>({ x: 0, y: 0, k: 1 });
  private readonly sizeSignal = signal<Size>({ width: 0, height: 0 });
  protected readonly panning = signal(false);

  /** Current pan/zoom; screen = world * k + (x, y). */
  readonly viewport: Signal<Viewport> = this.viewportSignal.asReadonly();
  /** Canvas size in CSS pixels. */
  readonly size: Signal<Size> = this.sizeSignal.asReadonly();
  /** Zoom as a whole percentage. */
  readonly zoomPercent = computed(() => Math.round(this.viewportSignal().k * 100));

  private readonly svg = viewChild.required<ElementRef<SVGSVGElement>>('svg');

  protected readonly roleDescription = $localize`:@@mapEditor.canvas.role:map canvas`;
  protected readonly gridId = uniqueId('lt-map-grid');
  protected readonly arrowId = uniqueId('lt-map-arrow');
  protected readonly gridFill = `url('${this.base()}#${this.gridId}')`;
  protected readonly arrowRef = `url('${this.base()}#${this.arrowId}')`;

  protected readonly transform = computed(() => {
    const { x, y, k } = this.viewportSignal();
    return `translate(${x.toFixed(2)} ${y.toFixed(2)}) scale(${k.toFixed(4)})`;
  });
  protected readonly showGrid = computed(() => this.viewportSignal().k >= GRID_MIN_ZOOM);

  protected readonly accent = computed(() => {
    const category = this.themeCategory();
    return category === null
      ? null
      : {
          solid: catColor(category),
          on: catColor(category, '-on'),
          soft: catColor(category, '-soft'),
        };
  });

  private readonly culled = computed<CullingResult>(
    () => {
      const scene = this.scene();
      if (scene === null) {
        return EMPTY_CULL;
      }
      const viewport = this.viewportSignal();
      const size = this.sizeSignal();
      if (!this.cullingEnabled() || size.width <= 0 || size.height <= 0) {
        // Not measured yet (or not laid out): render everything rather than nothing.
        return {
          nodeIds: [...scene.nodes.keys()],
          edgeIds: scene.cullEdges.map((edge) => edge.id),
          showText: viewport.k >= 0.35,
        };
      }
      return cull(
        scene.rects,
        scene.cullEdges,
        viewportRect(viewport, size),
        CULL_MARGIN / viewport.k,
        viewport.k,
      );
    },
    { equal: sameCull },
  );

  protected readonly showText = computed(() => this.culled().showText);

  protected readonly visibleNodes = computed<readonly SceneNode[]>(() => {
    const scene = this.scene();
    if (scene === null) {
      return [];
    }
    const nodes: SceneNode[] = [];
    for (const id of this.culled().nodeIds) {
      const node = scene.nodes.get(id);
      if (node !== undefined) {
        nodes.push(node);
      }
    }
    return nodes;
  });

  protected readonly visibleEdges = computed<readonly SceneEdge[]>(() => {
    const scene = this.scene();
    const edges: SceneEdge[] = [];
    if (scene !== null) {
      for (const id of this.culled().edgeIds) {
        const edge = scene.edgesById.get(id);
        if (edge !== undefined) {
          edges.push(edge);
        }
      }
    }
    return edges;
  });

  protected readonly visibleLinks = computed<readonly SceneLink[]>(() => {
    const scene = this.scene();
    const links: SceneLink[] = [];
    if (scene !== null) {
      for (const id of this.culled().edgeIds) {
        const link = scene.linksById.get(id);
        if (link !== undefined) {
          links.push(link);
        }
      }
    }
    return links;
  });

  protected readonly marks = computed(() => {
    const scene = this.scene();
    if (scene === null) {
      return [];
    }
    const rendered = new Set(this.culled().nodeIds);
    const result: { key: string; color: string; node: SceneNode }[] = [];
    for (const mark of this.remoteMarks()) {
      const node = scene.nodes.get(mark.nodeId);
      if (node !== undefined && rendered.has(mark.nodeId)) {
        result.push({ key: mark.key, color: catColor(mark.category), node });
      }
    }
    return result;
  });

  /** Outline of the drop target: a ring for a child drop, a bar above or below for siblings. */
  protected readonly dropMark = computed(() => {
    const target = this.dropTarget();
    const node = target === null ? undefined : this.scene()?.nodes.get(target.nodeId);
    if (target === null || node === undefined) {
      return null;
    }
    const { x, y, w, h } = node.rect;
    if (target.zone === 'child' || !target.valid) {
      return { x: x - 6, y: y - 6, w: w + 12, h: h + 12, r: node.radius + 6, valid: target.valid };
    }
    const barY = target.zone === 'before' ? y - 9 : y + h + 5;
    return { x, y: barY, w, h: 4, r: 2, valid: true };
  });

  /** Path of the cross-link being drawn, from the source's centre to the pointer. */
  protected readonly linkLine = computed(() => {
    const draft = this.linkDraft();
    const rect = draft === null ? undefined : this.scene()?.rects.get(draft.sourceId);
    if (draft === null || rect === undefined) {
      return null;
    }
    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;
    return `M${cx.toFixed(1)} ${cy.toFixed(1)}L${draft.x.toFixed(1)} ${draft.y.toFixed(1)}`;
  });

  protected readonly ghost = computed(() => {
    const ghost = this.dragGhost();
    if (ghost === null) {
      return null;
    }
    const { x, y, k } = this.viewportSignal();
    const left = ghost.x * k + x + 12;
    const top = ghost.y * k + y + 12;
    return {
      text: ghost.text,
      transform: `translate(${left.toFixed(1)}px, ${top.toFixed(1)}px)`,
    };
  });

  protected readonly screenCursors = computed(() => {
    const { x, y, k } = this.viewportSignal();
    const size = this.sizeSignal();
    return this.cursors()
      .map((cursor) => ({
        ...cursor,
        left: cursor.x * k + x,
        top: cursor.y * k + y,
      }))
      .filter(
        (cursor) =>
          size.width <= 0 ||
          (cursor.left >= -40 &&
            cursor.top >= -40 &&
            cursor.left <= size.width + 40 &&
            cursor.top <= size.height + 40),
      )
      .map((cursor) => ({
        ...cursor,
        color: catColor(cursor.category),
        onColor: catColor(cursor.category, '-on'),
        transform: `translate(${cursor.left.toFixed(1)}px, ${cursor.top.toFixed(1)}px)`,
      }));
  });

  private readonly pointers = new Map<number, Point>();
  private gesture: Gesture | null = null;
  private suppressClick = false;
  private pendingFit: { readable: number | undefined; focusId: string | undefined } | null = null;
  private frame: unknown = null;
  private queued = { dx: 0, dy: 0, factor: 1, at: null as Point | null };
  private bounds: DOMRect | null = null;

  constructor() {
    const destroyRef = inject(DestroyRef);
    afterNextRender(() => {
      this.observeSize(destroyRef);
    });
    destroyRef.onDestroy(() => {
      if (this.frame !== null) {
        this.frames.cancel(this.frame);
      }
    });
  }

  /** The rendered `<svg>` (for PNG export). */
  svgElement(): SVGSVGElement {
    return this.svg().nativeElement;
  }

  /** The pan/zoom group inside the SVG (for PNG export of the whole map). */
  worldElement(): SVGGElement | null {
    return this.svg().nativeElement.querySelector('g.world');
  }

  /** The canvas host, the focus target for keyboard shortcuts. */
  hostElement(): HTMLElement {
    return this.host;
  }

  /** Ignores the click that follows a gesture the page handled itself (a node drag). */
  suppressNextClick(): void {
    this.suppressClick = true;
  }

  /**
   * Pans `nodeId` into view when its box is not fully on screen (with a margin); keeps the zoom.
   * Returns false when the node is not laid out.
   */
  reveal(nodeId: string, margin = 32): boolean {
    const rect = this.screenRectOf(nodeId);
    const size = this.sizeSignal();
    if (rect === null) {
      return false;
    }
    if (size.width <= 0 || size.height <= 0) {
      return true;
    }
    const inside =
      rect.x >= margin &&
      rect.y >= margin &&
      rect.x + rect.w <= size.width - margin &&
      rect.y + rect.h <= size.height - margin;
    return inside || this.centerOn(nodeId);
  }

  /**
   * Fits the whole map, never enlarging past 100 %. Runs once the size is known. With
   * `readable`, a map that would only fit below that zoom is shown at `readable` instead,
   * centred on `focusId` (the root on first open), so text stays legible.
   */
  fit(readable?: number, focusId?: string): void {
    const size = this.sizeSignal();
    if (size.width <= 0 || size.height <= 0) {
      this.pendingFit = { readable, focusId };
      return;
    }
    this.pendingFit = null;
    this.cancelQueued();
    const scene = this.scene();
    const bounds = scene?.bounds ?? null;
    const padding = Math.min(FIT_PADDING, Math.floor(Math.min(size.width, size.height) / 2) - 1);
    let next = fitToContent(bounds, size, Math.max(0, padding));
    if (bounds !== null && next.k > 1) {
      next = centerOn({ ...next, k: 1 }, bounds, size);
    }
    const focus = focusId === undefined ? undefined : scene?.rects.get(focusId);
    if (readable !== undefined && next.k < readable && focus !== undefined) {
      next = centerOn({ ...next, k: clampZoom(readable) }, focus, size);
    }
    this.viewportSignal.set(next);
  }

  /** Pans so `nodeId` is centred at the current zoom; false when it is not rendered. */
  centerOn(nodeId: string): boolean {
    const rect = this.scene()?.rects.get(nodeId);
    const size = this.sizeSignal();
    if (rect === undefined || size.width <= 0 || size.height <= 0) {
      return false;
    }
    this.cancelQueued();
    this.viewportSignal.set(centerOn(this.viewportSignal(), rect, size));
    return true;
  }

  /** Zooms around the canvas centre by a factor (clamped to 0.1x–4x). */
  zoomBy(factor: number): void {
    const size = this.sizeSignal();
    this.cancelQueued();
    this.viewportSignal.set(
      zoomAt(this.viewportSignal(), { x: size.width / 2, y: size.height / 2 }, factor),
    );
  }

  /** Zooms to an absolute scale around the canvas centre. */
  zoomTo(k: number): void {
    this.zoomBy(clampZoom(k) / this.viewportSignal().k);
  }

  /** The node box in canvas-local CSS pixels (for overlays such as the text editor). */
  screenRectOf(nodeId: string): Rect | null {
    const rect = this.scene()?.rects.get(nodeId);
    if (rect === undefined) {
      return null;
    }
    const { x, y, k } = this.viewportSignal();
    return { x: rect.x * k + x, y: rect.y * k + y, w: rect.w * k, h: rect.h * k };
  }

  /** Converts a client (event) position to world coordinates. */
  clientToWorld(clientX: number, clientY: number): Point {
    return screenToWorld(this.viewportSignal(), this.local(clientX, clientY));
  }

  protected onPointerDown(event: PointerEvent): void {
    this.bounds = this.svgElement().getBoundingClientRect();
    if (closestId(event.target, 'data-toggle-id') !== null) {
      return;
    }
    const nodeId = closestId(event.target, 'data-node-id');
    if (nodeId !== null && event.button === 0 && this.pointers.size === 0) {
      this.nodePointerDown.emit({ nodeId, event });
      return;
    }
    if (event.button !== 0 && event.button !== 1) {
      return;
    }
    const point = this.local(event.clientX, event.clientY);
    this.pointers.set(event.pointerId, point);
    this.capture(event.pointerId);
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()] as [Point, Point];
      this.gesture = { kind: 'pinch', distance: distance(a, b), middle: middle(a, b) };
      this.suppressClick = true;
    } else if (this.pointers.size === 1) {
      this.gesture = { kind: 'pan', start: point, moved: false };
      this.suppressClick = false;
    }
    if (event.button === 1) {
      event.preventDefault();
    }
  }

  protected onPointerMove(event: PointerEvent): void {
    const point = this.local(event.clientX, event.clientY);
    if (event.pointerType !== 'touch') {
      this.pointerWorld.emit(screenToWorld(this.viewportSignal(), point));
    }
    const previous = this.pointers.get(event.pointerId);
    const gesture = this.gesture;
    if (previous === undefined || gesture === null) {
      return;
    }
    this.pointers.set(event.pointerId, point);
    if (gesture.kind === 'pinch') {
      const [a, b] = [...this.pointers.values()] as [Point, Point];
      const nextDistance = distance(a, b);
      const nextMiddle = middle(a, b);
      if (gesture.distance > 0 && nextDistance > 0) {
        this.queue(nextMiddle.x - gesture.middle.x, nextMiddle.y - gesture.middle.y);
        this.queueZoom(nextMiddle, nextDistance / gesture.distance);
      }
      gesture.distance = nextDistance;
      gesture.middle = nextMiddle;
      return;
    }
    if (!gesture.moved && distance(point, gesture.start) > CLICK_SLOP) {
      gesture.moved = true;
      this.suppressClick = true;
      this.panning.set(true);
    }
    if (gesture.moved) {
      this.queue(point.x - previous.x, point.y - previous.y);
    }
  }

  protected onPointerUp(event: PointerEvent): void {
    if (!this.pointers.delete(event.pointerId)) {
      return;
    }
    if (this.pointers.size === 1 && this.gesture?.kind === 'pinch') {
      const [remaining] = [...this.pointers.values()] as [Point];
      this.gesture = { kind: 'pan', start: remaining, moved: true };
      return;
    }
    if (this.pointers.size === 0) {
      this.gesture = null;
      this.panning.set(false);
    }
  }

  protected onPointerLeave(event: PointerEvent): void {
    if (event.pointerType !== 'touch') {
      this.pointerWorld.emit(null);
    }
  }

  protected onWheel(event: WheelEvent): void {
    event.preventDefault();
    this.bounds = this.svgElement().getBoundingClientRect();
    const scale = event.deltaMode === 1 ? WHEEL_LINE : event.deltaMode === 2 ? 400 : 1;
    const delta = event.deltaY * scale;
    const factor = Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.0015));
    this.queueZoom(this.local(event.clientX, event.clientY), factor);
  }

  protected onClick(event: MouseEvent): void {
    if (this.suppressClick) {
      this.suppressClick = false;
      return;
    }
    const toggleId = closestId(event.target, 'data-toggle-id');
    if (toggleId !== null) {
      this.toggleCollapse.emit(toggleId);
      return;
    }
    const nodeId = closestId(event.target, 'data-node-id');
    if (nodeId !== null) {
      this.nodeClick.emit({
        nodeId,
        additive: event.shiftKey || event.ctrlKey || event.metaKey,
      });
      return;
    }
    this.backgroundClick.emit();
  }

  protected onDoubleClick(event: MouseEvent): void {
    if (closestId(event.target, 'data-toggle-id') !== null) {
      return;
    }
    const nodeId = closestId(event.target, 'data-node-id');
    if (nodeId !== null) {
      this.nodeActivate.emit(nodeId);
    }
  }

  private capture(pointerId: number): void {
    const svg = this.svgElement();
    // Capture keeps the pan going when the pointer leaves the canvas.
    if ('setPointerCapture' in svg) {
      svg.setPointerCapture(pointerId);
    }
  }

  private local(clientX: number, clientY: number): Point {
    const bounds = this.bounds ?? this.svgElement().getBoundingClientRect();
    return { x: clientX - bounds.left, y: clientY - bounds.top };
  }

  private queue(dx: number, dy: number): void {
    this.queued.dx += dx;
    this.queued.dy += dy;
    this.schedule();
  }

  private queueZoom(at: Point, factor: number): void {
    if (!Number.isFinite(factor) || factor <= 0) {
      return;
    }
    this.queued.factor *= factor;
    this.queued.at = at;
    this.schedule();
  }

  private schedule(): void {
    this.frame ??= this.frames.request(() => {
      this.frame = null;
      this.flush();
    });
  }

  private flush(): void {
    const { dx, dy, factor, at } = this.queued;
    this.queued = { dx: 0, dy: 0, factor: 1, at: null };
    let next = this.viewportSignal();
    if (dx !== 0 || dy !== 0) {
      next = pan(next, { x: dx, y: dy });
    }
    if (factor !== 1 && at !== null) {
      next = zoomAt(next, at, factor);
    }
    this.viewportSignal.set(next);
  }

  private cancelQueued(): void {
    if (this.frame !== null) {
      this.frames.cancel(this.frame);
      this.frame = null;
    }
    this.queued = { dx: 0, dy: 0, factor: 1, at: null };
  }

  private observeSize(destroyRef: DestroyRef): void {
    const update = (width: number, height: number): void => {
      const previous = this.sizeSignal();
      if (previous.width === width && previous.height === height) {
        return;
      }
      this.bounds = null;
      if (previous.width > 0 && previous.height > 0) {
        // Keep the world point at the centre where it was.
        const v = this.viewportSignal();
        this.viewportSignal.set({
          x: v.x + (width - previous.width) / 2,
          y: v.y + (height - previous.height) / 2,
          k: v.k,
        });
      }
      this.sizeSignal.set({ width, height });
      const pending = this.pendingFit;
      if (pending !== null && width > 0 && height > 0) {
        this.fit(pending.readable, pending.focusId);
      }
    };
    update(this.host.clientWidth, this.host.clientHeight);
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (box !== undefined) {
        update(box.width, box.height);
      }
    });
    observer.observe(this.host);
    destroyRef.onDestroy(() => {
      observer.disconnect();
    });
  }

  /** Document URL without the fragment, so `url(#id)` references survive a `<base href>`. */
  private base(): string {
    const href = this.location.href;
    const hash = href.indexOf('#');
    return (hash === -1 ? href : href.slice(0, hash)).replaceAll("'", '%27');
  }
}

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function middle(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}
