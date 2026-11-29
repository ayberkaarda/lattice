import {
  booleanAttribute,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  LOCALE_ID,
  numberAttribute,
  output,
  signal,
  untracked,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { apiErrorMessage, toApiError } from '../../../core/http/api-error';
import { NEWEST_BEFORE, OperationsApi, seqFromLink } from '../../../core/http/operations-api';
import type { CanonicalOperation } from '../../../core/ws/generated/messages';
import { Avatar, Button, Icon } from '../../../shared/ui';
import { MapStore } from '../store/map.store';
import {
  affectedNodes,
  describeOperation,
  groupOperations,
  type HistoryLookup,
  knownRows,
} from './history-model';

/** How the panel names an actor. */
export interface HistoryPerson {
  readonly name: string;
  readonly avatarUrl?: string | null;
}

/** The nodes of the history entry the user picked, for the canvas to highlight. */
export interface HistoryHighlight {
  readonly seq: number;
  /** Affected nodes that still exist on the map. */
  readonly nodeIds: ReadonlySet<string>;
}

interface EntryView {
  readonly op: CanonicalOperation;
  readonly text: string;
  readonly badge: string | null;
}

interface GroupView {
  readonly key: string;
  readonly actorId: string;
  readonly name: string;
  readonly avatarUrl: string | null;
  readonly time: string;
  readonly isoTime: string;
  readonly entries: readonly EntryView[];
}

const DEFAULT_PAGE_SIZE = 50;

/** Union of two operation lists by sequence number, newest first. */
function mergeOperations(
  current: readonly CanonicalOperation[],
  incoming: readonly CanonicalOperation[],
): CanonicalOperation[] {
  const bySeq = new Map<number, CanonicalOperation>();
  for (const op of current) {
    bySeq.set(op.seq, op);
  }
  for (const op of incoming) {
    if (!bySeq.has(op.seq)) {
      bySeq.set(op.seq, op);
    }
  }
  return [...bySeq.values()].sort((a, b) => b.seq - a.seq);
}

/**
 * The map's operation history (spec 5.7): newest first, paged with `operations/?before=`,
 * grouped by person and minute. Picking an entry highlights the nodes it touched through
 * `highlight` (the page draws it on the canvas); picking it again, or Escape, clears it.
 * There is deliberately no "restore to here". New operations are fetched as the map advances.
 */
@Component({
  selector: 'app-map-history',
  imports: [Avatar, Button, Icon],
  templateUrl: './history-panel.html',
  styleUrl: './history-panel.css',
  host: { '(keydown.escape)': 'clearHighlight()' },
})
export class HistoryPanel {
  private readonly store = inject(MapStore);
  private readonly api = inject(OperationsApi);
  private readonly locale = inject(LOCALE_ID);

  /** Display names (and pictures) by user id. */
  readonly people = input<ReadonlyMap<string, HistoryPerson>>(new Map());
  /** The signed-in user, shown as "You". */
  readonly selfId = input<string | null>(null);
  readonly pageSize = input(DEFAULT_PAGE_SIZE, { transform: numberAttribute });
  /** Milliseconds to wait for a burst of changes before fetching them. */
  readonly refreshDelay = input(400, { transform: numberAttribute });
  /** Shows a close button that emits `closed`. */
  readonly closable = input(false, { transform: booleanAttribute });

  /** The picked entry's nodes, or null when nothing is highlighted. */
  readonly highlight = output<HistoryHighlight | null>();
  readonly closed = output();

  private readonly operations = signal<readonly CanonicalOperation[]>([]);
  private readonly before = signal<number | null>(NEWEST_BEFORE);
  private generation = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  /** The refresh in flight, if any; at most one runs at a time. */
  private refreshing: Promise<void> | null = null;
  /** A refresh was asked for while one ran; run once more when it ends. */
  private refreshAgain = false;

  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly loaded = signal(false);
  protected readonly hasMore = computed(() => this.before() !== null);
  /** The highlighted entry's sequence number. */
  readonly selectedSeq = signal<number | null>(null);
  protected readonly announcement = signal('');

  private readonly lookup = computed<HistoryLookup>(() => {
    const nodes = this.store.nodes();
    const links = this.store.links();
    const known = knownRows(this.operations());
    return {
      nodeText: (id) => nodes.get(id)?.text ?? known.texts.get(id),
      linkEnds: (id) => links.get(id) ?? known.links.get(id),
    };
  });

  protected readonly groups = computed<readonly GroupView[]>(() => {
    const lookup = this.lookup();
    const people = this.people();
    const self = this.selfId();
    const format = new Intl.DateTimeFormat(this.locale, { hour: 'numeric', minute: '2-digit' });
    const day = new Intl.DateTimeFormat(this.locale, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
    const today = new Date().toDateString();
    return groupOperations(this.operations()).map((group) => {
      const person = people.get(group.actorId);
      const date = new Date(group.time);
      return {
        key: group.key,
        actorId: group.actorId,
        name:
          group.actorId === self
            ? $localize`:@@mapEditor.history.you:You`
            : (person?.name ?? $localize`:@@mapEditor.history.unknown:Unknown member`),
        avatarUrl: person?.avatarUrl ?? null,
        time: (date.toDateString() === today ? format : day).format(date),
        isoTime: date.toISOString(),
        entries: group.operations.map((op) => ({
          op,
          text: describeOperation(op, lookup),
          badge:
            op.undo_of_seq !== null
              ? $localize`:@@mapEditor.history.undo:Undo`
              : op.redo_of_seq !== null
                ? $localize`:@@mapEditor.history.redo:Redo`
                : null,
        })),
      };
    });
  });

  constructor() {
    // A different map starts a fresh history.
    effect(() => {
      const mapId = this.store.mapId();
      untracked(() => {
        this.reset();
        if (mapId !== null) {
          void this.loadOlder();
        }
      });
    });
    // The map advanced: fetch the newer operations after a short pause.
    effect(() => {
      const version = this.store.canonical().version;
      untracked(() => {
        const newest = this.operations()[0]?.seq ?? 0;
        if (this.loaded() && version > newest) {
          this.scheduleRefresh();
        }
      });
    });
    inject(DestroyRef).onDestroy(() => {
      clearTimeout(this.refreshTimer);
      this.generation += 1;
    });
  }

  /** Loads the next older page. */
  async loadOlder(): Promise<void> {
    const mapId = this.store.mapId();
    const cursor = this.before();
    if (mapId === null || cursor === null || this.loading()) {
      return;
    }
    const generation = this.generation;
    this.loading.set(true);
    this.error.set(null);
    try {
      const page = await firstValueFrom(this.api.history(mapId, cursor, this.pageSize()));
      if (generation !== this.generation) {
        return;
      }
      this.operations.update((ops) => mergeOperations(ops, page.results));
      this.before.set(seqFromLink(page.next, 'before'));
      this.loaded.set(true);
    } catch (error: unknown) {
      if (generation === this.generation) {
        this.error.set(apiErrorMessage(toApiError(error)));
      }
    } finally {
      if (generation === this.generation) {
        this.loading.set(false);
      }
    }
    // Changes that arrived while the first page loaded.
    if (generation === this.generation && this.store.canonical().version > this.newestSeq()) {
      this.scheduleRefresh();
    }
  }

  /**
   * Fetches operations newer than the newest one shown. Refreshes never overlap: a call made
   * while one runs is folded into a single follow-up run, and resolves when that run is done.
   */
  refresh(): Promise<void> {
    if (this.refreshing !== null) {
      this.refreshAgain = true;
      return this.refreshing;
    }
    const run = async (): Promise<void> => {
      do {
        this.refreshAgain = false;
        await this.refreshOnce();
        // Read through a method: the flag is set by calls made while awaiting.
      } while (this.refreshRequested());
    };
    const running = run().finally(() => {
      if (this.refreshing === running) {
        this.refreshing = null;
      }
    });
    this.refreshing = running;
    return running;
  }

  private refreshRequested(): boolean {
    return this.refreshAgain;
  }

  private async refreshOnce(): Promise<void> {
    const mapId = this.store.mapId();
    if (mapId === null || !this.loaded()) {
      return;
    }
    const generation = this.generation;
    try {
      const page = await firstValueFrom(this.api.history(mapId, NEWEST_BEFORE, this.pageSize()));
      if (generation !== this.generation) {
        return;
      }
      // Compared with what is shown now, not with what was shown when the request started.
      const newest = this.newestSeq();
      const fresh = page.results.filter((op) => op.seq > newest);
      const gap = fresh.length === page.results.length && page.next !== null && newest > 0;
      if (gap) {
        // More changes than one page: start over from the newest page.
        this.operations.set(mergeOperations([], fresh));
        this.before.set(seqFromLink(page.next, 'before'));
      } else if (fresh.length > 0) {
        this.operations.update((ops) => mergeOperations(ops, fresh));
      }
    } catch {
      // A failed refresh keeps what is shown; the next change tries again.
    }
  }

  /** Clears everything and loads the newest page again. */
  async retry(): Promise<void> {
    if (!this.loaded()) {
      this.reset();
    }
    await this.loadOlder();
  }

  protected toggle(op: CanonicalOperation): void {
    if (this.selectedSeq() === op.seq) {
      this.clearHighlight();
      return;
    }
    const existing = this.store.nodes();
    const nodeIds = new Set(affectedNodes(op, this.lookup()).filter((id) => existing.has(id)));
    this.selectedSeq.set(op.seq);
    this.announcement.set(
      nodeIds.size === 0
        ? $localize`:@@mapEditor.history.gone:The nodes of this change are no longer on the map.`
        : nodeIds.size === 1
          ? $localize`:@@mapEditor.history.highlightOne:1 node highlighted on the map.`
          : $localize`:@@mapEditor.history.highlightMany:${nodeIds.size}:count: nodes highlighted on the map.`,
    );
    this.highlight.emit({ seq: op.seq, nodeIds });
  }

  /** Removes the highlight, if any. */
  clearHighlight(): void {
    if (this.selectedSeq() === null) {
      return;
    }
    this.selectedSeq.set(null);
    this.announcement.set('');
    this.highlight.emit(null);
  }

  private newestSeq(): number {
    return this.operations()[0]?.seq ?? 0;
  }

  private scheduleRefresh(): void {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      void this.refresh();
    }, this.refreshDelay());
  }

  private reset(): void {
    this.generation += 1;
    this.refreshAgain = false;
    clearTimeout(this.refreshTimer);
    this.operations.set([]);
    this.before.set(NEWEST_BEFORE);
    this.loading.set(false);
    this.loaded.set(false);
    this.error.set(null);
    if (this.selectedSeq() !== null) {
      this.selectedSeq.set(null);
      this.highlight.emit(null);
    }
  }
}
