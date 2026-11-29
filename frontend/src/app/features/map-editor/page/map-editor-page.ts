import { DOCUMENT } from '@angular/common';
import {
  afterNextRender,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  Injector,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { Title } from '@angular/platform-browser';
import { NavigationStart, Router, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';

import { AuthStore } from '../../../core/auth/auth.store';
import { type ApiError, toApiError } from '../../../core/http/api-error';
import type { MapSummary } from '../../../core/http/api-schema';
import { MapsApi } from '../../../core/http/maps-api';
import { MembersApi } from '../../../core/http/members-api';
import {
  Button,
  CATEGORY_NAMES,
  type Category,
  DialogService,
  MENU_IMPORTS,
  ToastService,
  Tooltip,
} from '../../../shared/ui';
import { MapExportLauncher } from '../../export/map-export-launcher';
import type { PngSource } from '../../export/png/svg-snapshot';
import { StatePanel } from '../../workspaces/ui/state-panel';
import { workspaceLink } from '../../workspaces/workspace-paths';
import {
  type DragGhost,
  type DropTarget,
  type LinkDraft,
  MapCanvas,
  type NodeClick,
  type NodePointer,
} from '../canvas/map-canvas';
import {
  type LayoutKind,
  type MapTheme,
  safeLayout,
  safeTheme,
  themeCategory,
} from '../canvas/node-style';
import { buildScene, type Scene } from '../canvas/scene';
import { type NodeVariant, variantForDepth } from '../canvas/text-measure';
import { TextMeasureService } from '../canvas/text-measure.service';
import type { Point } from '../canvas/viewport';
import { provideMapEditor } from '../data/map-ports';
import { isTextEvent, MapEditing } from '../editing/map-editing';
import { NodeEditor } from '../editing/node-editor';
import { ShortcutHelp } from '../editing/shortcut-help';
import {
  resolveHistoryShortcut,
  resolveLinkModeKey,
  resolveShortcut,
  type ShortcutAction,
} from '../editing/shortcuts';
import { type HistoryHighlight, HistoryPanel, type HistoryPerson } from '../history/history-panel';
import { MapOutline } from '../outline/map-outline';
import { MapPalette } from '../palette/map-palette';
import {
  collaboratorsOf,
  type PersonInfo,
  remoteCursorsOf,
  remoteMarksOf,
} from '../presence/collaborators';
import { PresenceBar } from '../presence/presence-bar';
import { MapStore } from '../store/map.store';
import { ViewStateStore } from '../store/view-state.store';
import { EditorIcon } from '../ui/editor-icon';
import {
  bannerFor,
  type ConnectionView,
  SYNC_LABELS,
  syncStatusFor,
  toastFor,
  undoUnresolvedToast,
} from './editor-messages';

/** The first view of a large map opens at least this zoomed in, around the root. */
export const READABLE_ZOOM = 0.6;

/** Members fetched for presence names; larger workspaces show "Someone" past this. */
const MEMBER_PAGE = 200;

const THEME_LABELS: Readonly<Record<MapTheme, string>> = {
  clay: $localize`:@@mapEditor.theme.clay:Clay`,
  ochre: $localize`:@@mapEditor.theme.ochre:Ochre`,
  moss: $localize`:@@mapEditor.theme.moss:Moss`,
  fern: $localize`:@@mapEditor.theme.fern:Fern`,
  lagoon: $localize`:@@mapEditor.theme.lagoon:Lagoon`,
  cobalt: $localize`:@@mapEditor.theme.cobalt:Cobalt`,
  iris: $localize`:@@mapEditor.theme.iris:Iris`,
  orchid: $localize`:@@mapEditor.theme.orchid:Orchid`,
};

const DEFAULT_THEME = 'default';

export interface ThemeOption {
  readonly value: MapTheme | typeof DEFAULT_THEME;
  readonly label: string;
  readonly category: Category | null;
}

export const THEME_OPTIONS: readonly ThemeOption[] = [
  {
    value: DEFAULT_THEME,
    label: $localize`:@@mapEditor.theme.default:Viridian (default)`,
    category: null,
  },
  ...(CATEGORY_NAMES as readonly MapTheme[]).map((name) => ({
    value: name,
    label: THEME_LABELS[name],
    category: themeCategory(name),
  })),
];

export type EditorPhase = 'loading' | 'ready' | 'missing' | 'archived' | 'error';

function isTextField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable
  );
}

/**
 * The collaborative map editor (spec 5.3–5.7): header with the title, sync state, actions and
 * the people on the map; a connection banner; the canvas with the text editor overlay; floating
 * view and zoom controls; the history panel; and the hidden outline, palette and export hosts.
 * It provides the map's socket, port adapters, stores, editing behaviour and text measurer, so
 * they live and die with the page.
 *
 * Keyboard (spec 5.5): single-key shortcuts are read from key presses on the canvas host only;
 * undo/redo and export also work elsewhere on the page outside text fields. See
 * `editing/shortcuts.ts` for the map and the in-app help.
 */
@Component({
  selector: 'app-map-editor-page',
  imports: [
    Button,
    EditorIcon,
    HistoryPanel,
    MapCanvas,
    MapExportLauncher,
    MapOutline,
    MapPalette,
    ...MENU_IMPORTS,
    NodeEditor,
    PresenceBar,
    RouterLink,
    StatePanel,
    Tooltip,
  ],
  // The text measurer is scoped to the page so its caches end with the editing session.
  // MapEditing comes first so it is torn down before the stores and can still save a draft.
  providers: [MapEditing, ...provideMapEditor(), TextMeasureService],
  templateUrl: './map-editor-page.html',
  styleUrl: './map-editor-page.css',
})
export class MapEditorPage {
  protected readonly store = inject(MapStore);
  protected readonly viewState = inject(ViewStateStore);
  protected readonly editing = inject(MapEditing);
  private readonly dialogs = inject(DialogService);
  private readonly maps = inject(MapsApi);
  private readonly membersApi = inject(MembersApi);
  private readonly auth = inject(AuthStore);
  private readonly toasts = inject(ToastService);
  private readonly titles = inject(Title);
  private readonly measure = inject(TextMeasureService);
  private readonly injector = inject(Injector);
  private readonly window = inject(DOCUMENT).defaultView;

  /** Route parameters, bound by the router. */
  readonly slug = input.required<string>();
  readonly mapId = input.required<string>();

  /** The canvas, once rendered: viewport control and coordinates for overlays. */
  readonly canvas = viewChild(MapCanvas);
  private readonly palette = viewChild(MapPalette);
  private readonly exporter = viewChild(MapExportLauncher);

  /** Nodes called out on the canvas (set by the history panel's highlight). */
  readonly highlight = signal<ReadonlySet<string>>(new Set());
  /** The history panel is shown next to the canvas. */
  readonly historyOpen = signal(false);

  protected readonly summary = signal<MapSummary | null>(null);
  protected readonly summaryError = signal<ApiError | null>(null);
  private readonly people = signal<ReadonlyMap<string, PersonInfo>>(new Map());
  private readonly online = signal(this.window?.navigator.onLine ?? true);
  /** True while the export dialog is open: every node is rendered so the PNG has them all. */
  protected readonly exporting = signal(false);
  /** Last pointer position over the canvas, in world coordinates. */
  private readonly pointer = signal<Point | null>(null);

  protected readonly backLink = computed(() => workspaceLink(this.slug()));
  protected readonly layoutKinds: readonly LayoutKind[] = ['radial', 'horizontal'];
  protected readonly backLabel = $localize`:@@mapEditor.backLabel:Back to the workspace`;
  protected readonly backSuffix = $localize`:@@mapEditor.backSuffix:, back to the workspace`;
  protected readonly untitled = $localize`:@@mapEditor.untitled:Untitled map`;
  protected readonly actionsLabel = $localize`:@@mapEditor.action.group:Map actions`;
  protected readonly searchLabel = $localize`:@@mapEditor.action.search:Search nodes`;
  protected readonly historyLabel = $localize`:@@mapEditor.action.history:History`;
  protected readonly exportLabel = $localize`:@@mapEditor.action.export:Export`;
  protected readonly helpLabel = $localize`:@@mapEditor.action.help:Keyboard shortcuts`;
  protected readonly viewToolbarLabel = $localize`:@@mapEditor.view.label:Map view`;
  protected readonly layoutGroupLabel = $localize`:@@mapEditor.layout.label:Layout`;
  protected readonly zoomToolbarLabel = $localize`:@@mapEditor.zoom.label:Zoom`;
  protected readonly zoomInLabel = $localize`:@@mapEditor.zoom.in:Zoom in`;
  protected readonly zoomOutLabel = $localize`:@@mapEditor.zoom.out:Zoom out`;
  protected readonly fitLabel = $localize`:@@mapEditor.zoom.fit:Fit the map to the screen`;
  protected readonly resetZoomHint = $localize`:@@mapEditor.zoom.resetHint:Reset to 100%`;
  protected readonly themeOptions = THEME_OPTIONS;

  readonly layout = computed<LayoutKind>(() => safeLayout(this.store.settings().layout));
  readonly theme = computed<MapTheme | null>(() => safeTheme(this.store.settings().theme));
  protected readonly themeCategory = computed(() => themeCategory(this.theme()));

  /** The last laid-out scene, kept on screen while a snapshot reload is running. */
  private retained: { readonly mapId: string; readonly scene: Scene } | null = null;

  /**
   * Laid-out geometry; null until the snapshot and the fonts are both ready. During a reload
   * (or after a failed one) the previous scene of the same map stays up.
   */
  readonly scene = computed<Scene | null>(() => {
    const mapId = this.mapId();
    if (!this.measure.ready()) {
      return null;
    }
    if (this.store.status() !== 'ready') {
      return this.retained?.mapId === mapId ? this.retained.scene : null;
    }
    const measurer = this.measure.measurer();
    const scene = buildScene(
      this.store.visibleTree(),
      this.store.visibleLinks(),
      this.layout(),
      (text, style) => measurer.measure(text, style),
    );
    this.retained = { mapId, scene };
    return scene;
  });

  readonly phase = computed<EditorPhase>(() => {
    const error = this.summaryError();
    if (error !== null) {
      return error.reason === 'NOT_FOUND' || error.reason === 'FORBIDDEN' ? 'missing' : 'error';
    }
    if (this.summary()?.archived_at != null) {
      return 'archived';
    }
    const scene = this.scene();
    if (scene === null && this.store.connectionState() === 'closed') {
      // The socket was refused before the map loaded: nothing to show.
      const code = this.store.closeCode();
      return code === 4410 ? 'archived' : code === 4403 ? 'missing' : 'error';
    }
    if (scene === null) {
      return this.store.status() === 'error' ? 'error' : 'loading';
    }
    return 'ready';
  });

  protected readonly selfId = computed(() => this.auth.user()?.id ?? null);
  protected readonly collaborators = computed(() =>
    collaboratorsOf(this.store.presence(), this.people(), this.selfId()),
  );
  protected readonly remoteMarks = computed(() =>
    remoteMarksOf(this.store.presence(), this.selfId()),
  );
  protected readonly cursors = computed(() =>
    remoteCursorsOf(this.store.presence(), this.people(), this.selfId()),
  );
  /** Names for the history panel. */
  protected readonly historyPeople = computed<ReadonlyMap<string, HistoryPerson>>(() =>
    this.people(),
  );

  private readonly connection = computed<ConnectionView>(() => ({
    state: this.store.connectionState(),
    closeCode: this.store.closeCode(),
    online: this.online(),
    pending: this.store.pendingCount(),
  }));
  protected readonly banner = computed(() =>
    this.phase() === 'ready' ? bannerFor(this.connection()) : null,
  );
  protected readonly sync = computed(() =>
    syncStatusFor(this.connection(), this.editing.canEdit()),
  );
  protected readonly syncLabel = computed(() => SYNC_LABELS[this.sync()]);

  protected readonly mapTitle = computed(() => {
    const title = this.summary()?.title;
    if (title !== undefined) {
      return title;
    }
    const rootId = this.store.rootId();
    const root = rootId === null ? undefined : this.store.nodes().get(rootId);
    return root?.text ?? '';
  });
  protected readonly canvasLabel = computed(
    () =>
      $localize`:@@mapEditor.canvas.label:${this.mapTitle()}:title: map. Press question mark for keyboard shortcuts; the outline lists every node.`,
  );
  protected readonly layoutLabels: Readonly<Record<LayoutKind, string>> = {
    radial: $localize`:@@mapEditor.layout.radial:Radial layout`,
    horizontal: $localize`:@@mapEditor.layout.horizontal:Tree layout`,
  };
  protected readonly themeLabel = computed(() => {
    const theme = this.theme();
    const name = theme === null ? THEME_OPTIONS[0]?.label : THEME_LABELS[theme];
    return $localize`:@@mapEditor.theme.trigger:Map colour: ${name ?? ''}:name:`;
  });

  /** The text editor overlay for the node being edited (zero or one entry, keyed by node). */
  protected readonly editorBoxes = computed(() => {
    const session = this.editing.session();
    const id = this.store.editingNodeId();
    const canvas = this.canvas();
    if (session === null || canvas === undefined) {
      return [];
    }
    if (id !== session.nodeId) {
      return [];
    }
    const node = this.scene()?.nodes.get(id);
    const rect = canvas.screenRectOf(id);
    if (node === undefined || rect === null) {
      return [];
    }
    const variant: NodeVariant = variantForDepth(node.depth);
    return [
      {
        id,
        key: `${id}:${String(session.rev)}`,
        rect,
        zoom: canvas.viewport().k,
        variant,
        icon: node.iconPath !== null,
        text: untracked(() => this.editing.session()?.draft ?? ''),
        original: session.baseText,
      },
    ];
  });

  protected readonly draggingId = computed(() => {
    const drag = this.editing.drag();
    return drag?.active === true ? drag.nodeId : null;
  });
  protected readonly dropTarget = computed<DropTarget | null>(() => {
    const plan = this.editing.drag()?.plan ?? null;
    if (plan !== null) {
      return { nodeId: plan.targetId, zone: plan.zone, valid: plan.valid };
    }
    const target = this.editing.linkTarget();
    return target === null
      ? null
      : { nodeId: target, zone: 'child', valid: target !== this.editing.linkSource() };
  });
  protected readonly dragGhost = computed<DragGhost | null>(() => {
    const drag = this.editing.drag();
    if (drag?.active !== true || drag.world === null) {
      return null;
    }
    return { text: this.store.nodes().get(drag.nodeId)?.text ?? '', ...drag.world };
  });
  protected readonly linkDraft = computed<LinkDraft | null>(() => {
    const source = this.editing.linkSource();
    if (source === null) {
      return null;
    }
    const target = this.editing.linkTarget();
    const rect = target === null ? undefined : this.scene()?.rects.get(target);
    if (rect !== undefined) {
      return { sourceId: source, x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
    }
    const pointer = this.pointer();
    return pointer === null ? null : { sourceId: source, ...pointer };
  });

  /** The PNG source: the live SVG, fitted to the whole (unculled) map. */
  protected readonly pngSource = async (): Promise<PngSource | null> => {
    this.exporting.set(true);
    await this.nextRender();
    const canvas = this.canvas();
    if (canvas === undefined) {
      return null;
    }
    const svg = canvas.svgElement();
    const world = canvas.worldElement();
    const bounds = this.scene()?.bounds ?? null;
    return world === null || bounds === null ? { svg } : { svg, world: { element: world, bounds } };
  };

  private fitted: string | null = null;
  private dragCleanup: (() => void) | null = null;
  /** The map whose kept draft was already offered back. */
  private draftOffered: string | null = null;
  /** The map currently open, for keeping its draft when the page changes maps. */
  private openedMap: string | null = null;

  constructor() {
    const destroyRef = inject(DestroyRef);
    const document = inject(DOCUMENT);
    effect(() => {
      const mapId = this.mapId();
      untracked(() => {
        this.openMap(mapId);
      });
    });
    effect(() => {
      const slug = this.slug();
      untracked(() => {
        void this.loadPeople(slug);
      });
    });
    effect(() => {
      const title = this.mapTitle();
      if (title !== '') {
        this.titles.setTitle($localize`:@@mapEditor.title:${title}:title: – Lattice`);
      }
    });
    effect(() => {
      const scene = this.scene();
      if (scene === null) {
        return;
      }
      const key = `${this.mapId()}|${scene.layout}`;
      if (key !== this.fitted) {
        this.fitted = key;
        untracked(() => {
          void this.nextRender().then(() => {
            this.canvas()?.fit(READABLE_ZOOM, this.store.rootId() ?? undefined);
          });
        });
      }
    });

    effect(() => {
      if (this.phase() !== 'ready') {
        return;
      }
      const mapId = this.mapId();
      if (this.draftOffered !== mapId) {
        this.draftOffered = mapId;
        untracked(() => {
          this.editing.offerKeptDraft(mapId);
        });
      }
    });

    const events = this.store.events.subscribe((event) => {
      if (isTextEvent(event)) {
        // The editing layer keeps the draft and explains what happened.
        return;
      }
      if (event.type === 'snapshot-failed' && this.scene() === null) {
        // Nothing is shown yet: the error panel explains it.
        return;
      }
      const toast = toastFor(event, () => {
        void this.store.reload();
      });
      if (toast !== null) {
        this.toasts.show(toast);
      }
    });
    const unresolved = this.store.undoUnresolved.subscribe(({ action }) => {
      this.toasts.show(undoUnresolvedToast(action));
    });
    const onDocumentKey = (event: KeyboardEvent): void => {
      this.onDocumentKey(event);
    };
    const goOnline = (): void => {
      this.online.set(true);
    };
    const goOffline = (): void => {
      this.online.set(false);
    };
    const keepDraft = (): void => {
      this.editing.keepDraft(this.openedMap);
    };
    // Leaving the page through the router: save the draft while the socket is still open.
    const leaving = inject(Router).events.subscribe((event) => {
      if (event instanceof NavigationStart) {
        keepDraft();
      }
    });
    document.addEventListener('keydown', onDocumentKey);
    this.window?.addEventListener('pagehide', keepDraft);
    this.window?.addEventListener('online', goOnline);
    this.window?.addEventListener('offline', goOffline);
    destroyRef.onDestroy(() => {
      events.unsubscribe();
      unresolved.unsubscribe();
      leaving.unsubscribe();
      keepDraft();
      this.window?.removeEventListener('pagehide', keepDraft);
      document.removeEventListener('keydown', onDocumentKey);
      this.window?.removeEventListener('online', goOnline);
      this.window?.removeEventListener('offline', goOffline);
      this.dragCleanup?.();
    });
  }

  /**
   * Shows a node: expands its collapsed ancestors, selects it and centres it. Used by any "go to
   * node" action; resolves false for an unknown node.
   */
  async jumpTo(nodeId: string): Promise<boolean> {
    const nodes = this.store.nodes();
    if (!nodes.has(nodeId)) {
      return false;
    }
    const writes: Promise<unknown>[] = [];
    for (
      let id = nodes.get(nodeId)?.parentId ?? null;
      id !== null;
      id = nodes.get(id)?.parentId ?? null
    ) {
      if (this.viewState.isCollapsed(id)) {
        writes.push(this.viewState.setCollapsed(id, false));
      }
    }
    this.store.select([nodeId]);
    await this.nextRender();
    this.canvas()?.centerOn(nodeId);
    void Promise.all(writes);
    return true;
  }

  /** The rendered SVG; null while the map is loading. */
  svgElement(): SVGSVGElement | null {
    return this.canvas()?.svgElement() ?? null;
  }

  /** Opens the export dialog; every node is rendered while it is open. */
  async openExport(): Promise<void> {
    const exporter = this.exporter();
    if (exporter === undefined || exporter.isOpen) {
      return;
    }
    this.exporting.set(true);
    try {
      await exporter.open();
    } finally {
      this.exporting.set(false);
    }
  }

  /** Opens the command palette. */
  openPalette(): void {
    void this.palette()?.open();
  }

  /** Shows the keyboard reference. */
  openHelp(): void {
    this.dialogs.open(ShortcutHelp, { size: 'md' });
  }

  toggleHistory(): void {
    if (this.historyOpen()) {
      this.closeHistory();
    } else {
      this.historyOpen.set(true);
    }
  }

  protected closeHistory(): void {
    this.historyOpen.set(false);
    this.highlight.set(new Set());
  }

  protected onHistoryHighlight(highlight: HistoryHighlight | null): void {
    this.highlight.set(highlight?.nodeIds ?? new Set());
    const first = highlight === null ? undefined : [...highlight.nodeIds][0];
    if (first !== undefined) {
      this.canvas()?.reveal(first);
    }
  }

  /** The palette picked a node (already selected, branches opened): bring it into view. */
  protected async onJump(nodeId: string): Promise<void> {
    await this.nextRender();
    this.canvas()?.centerOn(nodeId);
  }

  /** Enter or double-click in the outline: show that node on the canvas. */
  protected onOutlineActivate(nodeId: string): void {
    this.canvas()?.reveal(nodeId);
  }

  /** Keys pressed while the canvas (or the text editor inside it) has focus. */
  protected onCanvasKey(event: KeyboardEvent): void {
    const onCanvas = event.target === this.canvas()?.hostElement();
    if (onCanvas && this.editing.linkSource() !== null) {
      const linkKey = resolveLinkModeKey(event);
      if (linkKey !== null) {
        event.preventDefault();
        if (linkKey === 'confirm') {
          this.editing.confirmLinkTarget();
        } else if (linkKey === 'cancel') {
          this.editing.cancelLink();
        } else {
          const target = this.editing.moveLinkTarget(linkKey);
          this.revealAfterRender(target);
        }
        return;
      }
    }
    const action = resolveShortcut(event, {
      onCanvas,
      hasSelection: this.store.selectedIds().length > 0,
    });
    if (action === null || action === 'undo' || action === 'redo' || action === 'export') {
      // History and export keys are handled at document level.
      return;
    }
    event.preventDefault();
    this.run(action);
  }

  protected onNodeEditorCommit(nodeId: string, text: string): void {
    this.editing.commitText(nodeId, text);
    this.focusCanvas();
  }

  protected onNodeEditorCancel(): void {
    this.editing.cancelEdit();
    this.focusCanvas();
  }

  protected onNodeActivate(nodeId: string): void {
    if (this.editing.linkSource() === null) {
      this.editing.beginEdit(nodeId);
    }
  }

  /** A press on a node: follows the pointer on the window until release (drag and drop). */
  protected onNodePointerDown(press: NodePointer): void {
    const { event, nodeId } = press;
    const view = this.window;
    if (view === null || !this.editing.pressNode(nodeId, event.clientX, event.clientY)) {
      return;
    }
    const move = (moved: PointerEvent): void => {
      const canvas = this.canvas();
      const scene = this.scene();
      if (canvas !== undefined && scene !== null) {
        this.editing.movePointer(
          moved.clientX,
          moved.clientY,
          canvas.clientToWorld(moved.clientX, moved.clientY),
          scene.rects,
        );
      }
    };
    const cleanup = (): void => {
      view.removeEventListener('pointermove', move);
      view.removeEventListener('pointerup', up);
      view.removeEventListener('pointercancel', cancel);
      this.dragCleanup = null;
    };
    const up = (): void => {
      cleanup();
      if (this.editing.releasePointer()) {
        this.canvas()?.suppressNextClick();
      }
    };
    const cancel = (): void => {
      cleanup();
      this.editing.escape();
    };
    this.dragCleanup?.();
    view.addEventListener('pointermove', move);
    view.addEventListener('pointerup', up);
    view.addEventListener('pointercancel', cancel);
    this.dragCleanup = cleanup;
  }

  protected retry(): void {
    if (this.summaryError() !== null) {
      this.openMap(this.mapId());
      return;
    }
    void this.store.reload();
  }

  protected onNodeClick(click: NodeClick): void {
    if (this.editing.linkSource() !== null) {
      this.editing.completeLink(click.nodeId);
      return;
    }
    if (click.additive) {
      this.store.toggleSelected(click.nodeId);
    } else {
      this.store.select([click.nodeId]);
    }
  }

  protected onBackground(): void {
    if (this.editing.linkSource() !== null) {
      this.editing.cancelLink();
      return;
    }
    this.store.clearSelection();
  }

  protected onToggle(nodeId: string): void {
    this.editing.toggleCollapse(nodeId);
  }

  protected onPointer(point: Point | null): void {
    this.pointer.set(point);
    this.store.publishCursor(
      point === null ? null : { x: Math.round(point.x), y: Math.round(point.y) },
    );
  }

  protected setLayout(layout: LayoutKind): void {
    if (layout !== this.layout() && this.editing.writable()) {
      this.store.updateSettings({ layout });
    }
  }

  protected setTheme(value: string | undefined): void {
    if (!this.editing.canEdit()) {
      return;
    }
    if (value === DEFAULT_THEME) {
      if (this.theme() !== null) {
        this.store.updateSettings({ theme: null });
      }
      return;
    }
    const theme = safeTheme(value);
    if (theme !== null && theme !== this.theme()) {
      this.store.updateSettings({ theme });
    }
  }

  protected resetZoomLabel(percent: number): string {
    return $localize`:@@mapEditor.zoom.reset:Zoom ${percent}:percent:%, reset to 100%`;
  }

  protected zoomIn(): void {
    this.canvas()?.zoomBy(1.25);
  }

  protected zoomOut(): void {
    this.canvas()?.zoomBy(0.8);
  }

  protected resetZoom(): void {
    this.canvas()?.zoomTo(1);
  }

  protected fit(): void {
    this.canvas()?.fit();
  }

  private run(action: ShortcutAction): void {
    switch (action) {
      case 'create-child':
        this.revealAfterRender(this.editing.createChild());
        return;
      case 'create-sibling':
        this.revealAfterRender(this.editing.createSibling());
        return;
      case 'edit':
        this.editing.beginEdit();
        return;
      case 'escape':
        this.editing.escape();
        return;
      case 'delete':
        void this.editing.deleteSelection().then(() => {
          this.focusCanvas();
        });
        return;
      case 'go-parent':
        this.revealAfterRender(this.editing.navigate('parent'));
        return;
      case 'go-child':
        this.revealAfterRender(this.editing.navigate('child'));
        return;
      case 'go-previous':
        this.revealAfterRender(this.editing.navigate('previous'));
        return;
      case 'go-next':
        this.revealAfterRender(this.editing.navigate('next'));
        return;
      case 'toggle-collapse':
        this.editing.toggleCollapse();
        return;
      case 'link-mode':
        this.editing.startLink();
        return;
      case 'palette':
        this.openPalette();
        return;
      case 'help':
        this.openHelp();
        return;
      default:
        return;
    }
  }

  /** Undo/redo and export work anywhere on the page except in text fields and dialogs. */
  private onDocumentKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || this.phase() !== 'ready' || isTextField(event.target)) {
      return;
    }
    if (
      event.target instanceof Element &&
      event.target.closest('.cdk-overlay-container') !== null
    ) {
      return;
    }
    const history = resolveHistoryShortcut(event);
    if (history !== null) {
      event.preventDefault();
      void (history === 'undo' ? this.editing.undo() : this.editing.redo());
      return;
    }
    if (resolveShortcut(event, { onCanvas: false, hasSelection: false }) === 'export') {
      event.preventDefault();
      void this.openExport();
    }
  }

  private revealAfterRender(nodeId: string | null): void {
    if (nodeId !== null) {
      void this.nextRender().then(() => {
        this.canvas()?.reveal(nodeId);
      });
    }
  }

  private focusCanvas(): void {
    this.canvas()?.hostElement().focus({ preventScroll: true });
  }

  private nextRender(): Promise<void> {
    return new Promise((resolve) => {
      afterNextRender(
        () => {
          resolve();
        },
        { injector: this.injector },
      );
    });
  }

  private openMap(mapId: string): void {
    // A draft of the map being left is kept for its next visit.
    this.editing.keepDraft(this.openedMap);
    this.editing.cancelEdit();
    this.openedMap = mapId;
    this.fitted = null;
    this.summary.set(null);
    this.summaryError.set(null);
    this.historyOpen.set(false);
    this.highlight.set(new Set());
    const actorId = this.selfId();
    this.store.open(mapId, actorId === null ? {} : { actorId });
    void this.loadSummary(mapId);
  }

  private async loadSummary(mapId: string): Promise<void> {
    try {
      const summary = await firstValueFrom(this.maps.get(mapId));
      if (mapId === this.mapId()) {
        this.summary.set(summary);
      }
    } catch (caught: unknown) {
      if (mapId !== this.mapId()) {
        return;
      }
      const error = toApiError(caught);
      this.summaryError.set(error);
      if (error.reason === 'NOT_FOUND' || error.reason === 'FORBIDDEN') {
        this.store.close();
      }
    }
  }

  private async loadPeople(slug: string): Promise<void> {
    try {
      const page = await firstValueFrom(this.membersApi.list(slug, { page_size: MEMBER_PAGE }));
      if (slug === this.slug()) {
        this.people.set(
          new Map(
            page.results.map((member) => [
              member.user_id,
              { name: member.display_name, avatarUrl: member.avatar_url },
            ]),
          ),
        );
      }
    } catch {
      // Names are a nicety; presence still works with "Someone".
    }
  }
}
