import { computed, inject, Injectable, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { type ApiError, toApiError } from '../../../../core/http/api-error';
import type { MapListQuery, MapSummary } from '../../../../core/http/api-schema';
import { cursorFromLink } from '../../../../core/http/keyset';
import { MapsApi } from '../../../../core/http/maps-api';
import type { LoadStatus } from '../../data/paged-list';

export const MAP_PAGE_SIZE = 24;

/**
 * Active maps of the open workspace, most recently changed first, page by page. Archiving
 * removes a map from the list at once; restoring puts it back.
 */
@Injectable()
export class WorkspaceMaps {
  private readonly api = inject(MapsApi);
  private generation = 0;
  private readonly cursor = signal<string | null>(null);

  readonly slug = signal<string | null>(null);
  readonly items = signal<readonly MapSummary[]>([]);
  readonly status = signal<LoadStatus>('idle');
  readonly error = signal<ApiError | null>(null);
  readonly loadingMore = signal(false);
  readonly moreError = signal<ApiError | null>(null);
  /** Ids with an archive or restore request in flight. */
  readonly busy = signal<ReadonlySet<string>>(new Set());

  readonly hasMore = computed(() => this.cursor() !== null);
  /** No maps at all: nothing loaded and no further page. */
  readonly isEmpty = computed(
    () => this.status() === 'ready' && this.items().length === 0 && this.cursor() === null,
  );

  /** Loads the first page of `slug`'s maps, replacing any other workspace's list. */
  async load(slug: string): Promise<void> {
    const generation = ++this.generation;
    this.slug.set(slug);
    this.items.set([]);
    this.cursor.set(null);
    this.status.set('loading');
    this.error.set(null);
    this.moreError.set(null);
    try {
      const page = await firstValueFrom(this.api.list(slug, this.query(null)));
      if (generation === this.generation) {
        this.items.set(page.results);
        this.cursor.set(cursorFromLink(page.next));
        this.status.set('ready');
      }
    } catch (caught: unknown) {
      if (generation === this.generation) {
        this.error.set(toApiError(caught));
        this.status.set('error');
      }
    }
  }

  reload(): Promise<void> {
    const slug = this.slug();
    return slug === null ? Promise.resolve() : this.load(slug);
  }

  async loadMore(): Promise<void> {
    const slug = this.slug();
    const cursor = this.cursor();
    if (slug === null || cursor === null || this.loadingMore()) {
      return;
    }
    const generation = this.generation;
    this.loadingMore.set(true);
    this.moreError.set(null);
    try {
      const page = await firstValueFrom(this.api.list(slug, this.query(cursor)));
      if (generation === this.generation) {
        const known = new Set(this.items().map((map) => map.id));
        this.items.update((items) => [
          ...items,
          ...page.results.filter((map) => !known.has(map.id)),
        ]);
        this.cursor.set(cursorFromLink(page.next));
      }
    } catch (caught: unknown) {
      if (generation === this.generation) {
        this.moreError.set(toApiError(caught));
      }
    } finally {
      if (generation === this.generation) {
        this.loadingMore.set(false);
      }
    }
  }

  /** Archives a map (owners); resolves to the error, or null when it left the list. */
  async archive(map: MapSummary): Promise<ApiError | null> {
    return this.run(map.id, async () => {
      await firstValueFrom(this.api.archive(map.id));
      this.items.update((items) => items.filter((item) => item.id !== map.id));
      if (this.items().length === 0 && this.cursor() !== null) {
        // The loaded page emptied while more exist: show the next one instead of "no maps".
        void this.loadMore();
      }
    });
  }

  /** Restores an archived map and puts it back at the top of the list. */
  async restore(map: MapSummary): Promise<ApiError | null> {
    return this.run(map.id, async () => {
      const restored = await firstValueFrom(this.api.unarchive(map.id));
      this.items.update((items) => [restored, ...items.filter((item) => item.id !== map.id)]);
    });
  }

  private async run(id: string, work: () => Promise<void>): Promise<ApiError | null> {
    if (this.busy().has(id)) {
      return null;
    }
    this.busy.update((busy) => new Set([...busy, id]));
    try {
      await work();
      return null;
    } catch (caught: unknown) {
      return toApiError(caught);
    } finally {
      this.busy.update((busy) => new Set([...busy].filter((item) => item !== id)));
    }
  }

  private query(cursor: string | null): MapListQuery {
    return {
      archived: false,
      ordering: '-updated_at',
      page_size: MAP_PAGE_SIZE,
      ...(cursor === null ? {} : { cursor }),
    };
  }
}
