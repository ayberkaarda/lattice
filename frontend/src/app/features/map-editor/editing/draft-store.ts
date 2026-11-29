import { effect, inject, Injectable, untracked } from '@angular/core';

import { AuthStore } from '../../../core/auth/auth.store';

/** A draft kept between editor sessions of one map. */
export interface KeptDraft {
  readonly nodeId: string;
  readonly text: string;
  readonly baseText: string;
}

/**
 * Unsaved node text kept in memory while the app is open, keyed by account and map, so leaving
 * the editor (another route, another map) does not lose it. Nothing is written to browser
 * storage, and every draft is forgotten as soon as the signed-in account changes or signs out,
 * so one person's text is never offered to another. A full page reload loses the drafts.
 */
@Injectable({ providedIn: 'root' })
export class DraftKeeper {
  private readonly drafts = new Map<string, KeptDraft>();
  private account: string | null | undefined = undefined;

  constructor() {
    const auth = inject(AuthStore, { optional: true });
    if (auth !== null) {
      effect(() => {
        const id = auth.user()?.id ?? null;
        untracked(() => {
          if (this.account !== undefined && this.account !== id) {
            this.drafts.clear();
          }
          this.account = id;
        });
      });
    }
  }

  keep(userId: string | null, mapId: string, draft: KeptDraft): void {
    this.drafts.set(key(userId, mapId), draft);
  }

  peek(userId: string | null, mapId: string): KeptDraft | null {
    return this.drafts.get(key(userId, mapId)) ?? null;
  }

  forget(userId: string | null, mapId: string): void {
    this.drafts.delete(key(userId, mapId));
  }

  /** Number of kept drafts (for tests and diagnostics). */
  get size(): number {
    return this.drafts.size;
  }
}

function key(userId: string | null, mapId: string): string {
  return `${userId ?? ''}\u0000${mapId}`;
}
