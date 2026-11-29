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
import { RouterLink } from '@angular/router';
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
  MENU_IMPORTS,
  ToastService,
  Tooltip,
} from '../../../shared/ui';
import { StatePanel } from '../../workspaces/ui/state-panel';
import { workspaceLink } from '../../workspaces/workspace-paths';
import { MapCanvas, type NodeClick } from '../canvas/map-canvas';
import {
  type LayoutKind,
  type MapTheme,
  safeLayout,
  safeTheme,
  themeCategory,
} from '../canvas/node-style';
import { buildScene, type Scene } from '../canvas/scene';
import { TextMeasureService } from '../canvas/text-measure.service';
import type { Point } from '../canvas/viewport';
import { provideMapEditor } from '../data/map-ports';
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

/**
 * The collaborative map editor (spec 5.3, 5.4, 5.7): header with the title, sync state and
 * the people on the map; a connection banner; the canvas; and floating view and zoom controls.
 * It provides the map's socket, port adapters and stores, so they live and die with the page.
 *
 * Extension points for the side features and for editing are documented on the members below
 * (`jumpTo`, `highlight`, `svgElement`, `canvas`, the `editing` slot in the template).
 */
@Component({
  selector: 'app-map-editor-page',
  imports: [
    Button,
    EditorIcon,
    MapCanvas,
    ...MENU_IMPORTS,
    PresenceBar,
    RouterLink,
    StatePanel,
    Tooltip,
  ],
  providers: [...provideMapEditor()],
  templateUrl: './map-editor-page.html',
  styleUrl: './map-editor-page.css',
})
export class MapEditorPage {
  protected readonly store = inject(MapStore);
  protected readonly viewState = inject(ViewStateStore);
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

  /** The canvas, once rendered: viewport control and coordinates for overlays (wave 3). */
  readonly canvas = viewChild(MapCanvas);

  /**
   * Nodes the history panel wants called out; set it (or clear it with an empty set) from the
   * panel's highlight output.
   */
  readonly highlight = signal<ReadonlySet<string>>(new Set());

  protected readonly summary = signal<MapSummary | null>(null);
  protected readonly summaryError = signal<ApiError | null>(null);
  private readonly people = signal<ReadonlyMap<string, PersonInfo>>(new Map());
  private readonly online = signal(this.window?.navigator.onLine ?? true);

  protected readonly backLink = computed(() => workspaceLink(this.slug()));
  protected readonly layoutKinds: readonly LayoutKind[] = ['radial', 'horizontal'];
  protected readonly backLabel = $localize`:@@mapEditor.backLabel:Back to the workspace`;
  protected readonly untitled = $localize`:@@mapEditor.untitled:Untitled map`;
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

  /** Laid-out geometry; null until the snapshot and the fonts are both ready. */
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

  private readonly connection = computed<ConnectionView>(() => ({
    state: this.store.connectionState(),
    closeCode: this.store.closeCode(),
    online: this.online(),
    pending: this.store.pendingCount(),
  }));
  protected readonly banner = computed(() =>
    this.phase() === 'ready' ? bannerFor(this.connection()) : null,
  );
  protected readonly sync = computed(() => syncStatusFor(this.connection(), this.store.canEdit()));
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
      $localize`:@@mapEditor.canvas.label:${this.mapTitle()}:title: map. Use the outline to browse nodes with the keyboard.`,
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

  private fitted: string | null = null;

  constructor() {
    const destroyRef = inject(DestroyRef);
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
          afterNextRender(
            () => {
              this.canvas()?.fit(READABLE_ZOOM, this.store.rootId() ?? undefined);
            },
            { injector: this.injector },
          );
        });
      }
    });

    const events = this.store.events.subscribe((event) => {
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
    const goOnline = (): void => {
      this.online.set(true);
    };
    const goOffline = (): void => {
      this.online.set(false);
    };
    this.window?.addEventListener('online', goOnline);
    this.window?.addEventListener('offline', goOffline);
    destroyRef.onDestroy(() => {
      events.unsubscribe();
      this.window?.removeEventListener('online', goOnline);
      this.window?.removeEventListener('offline', goOffline);
    });
  }

  /**
   * Shows a node: expands its collapsed ancestors, selects it and centres it. Used by the command
   * palette and any "go to node" action; resolves false for an unknown node.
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
    await new Promise<void>((resolve) => {
      afterNextRender(
        () => {
          this.canvas()?.centerOn(nodeId);
          resolve();
        },
        { injector: this.injector },
      );
    });
    void Promise.all(writes);
    return true;
  }

  /** The rendered SVG, for PNG export; null while the map is loading. */
  svgElement(): SVGSVGElement | null {
    return this.canvas()?.svgElement() ?? null;
  }

  protected retry(): void {
    if (this.summaryError() !== null) {
      this.openMap(this.mapId());
      return;
    }
    void this.store.reload();
  }

  protected onNodeClick(click: NodeClick): void {
    if (click.additive) {
      this.store.toggleSelected(click.nodeId);
    } else {
      this.store.select([click.nodeId]);
    }
  }

  protected onBackground(): void {
    this.store.clearSelection();
  }

  protected onToggle(nodeId: string): void {
    void this.viewState.toggle(nodeId).then((error) => {
      if (error !== null) {
        this.toasts.show({
          tone: 'error',
          message: $localize`:@@mapEditor.toast.collapse:That branch could not be folded or unfolded. Try again.`,
        });
      }
    });
  }

  protected onPointer(point: Point | null): void {
    this.store.publishCursor(
      point === null ? null : { x: Math.round(point.x), y: Math.round(point.y) },
    );
  }

  protected setLayout(layout: LayoutKind): void {
    if (layout !== this.layout()) {
      this.store.updateSettings({ layout });
    }
  }

  protected setTheme(value: string | undefined): void {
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

  private openMap(mapId: string): void {
    this.fitted = null;
    this.summary.set(null);
    this.summaryError.set(null);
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
