import { Injectable } from '@angular/core';

interface PendingEntry {
  readonly path: string;
  readonly fragment: string;
}

/** The path of an app URL, without query and fragment. */
function pathOf(url: string): string {
  const end = url.search(/[?#]/);
  return end === -1 ? url : url.slice(0, end);
}

/**
 * Holds the URL fragment (for example `token=…` from an invitation link) of a page a signed-out
 * visitor was sent away from, in memory only. The session guards stash it and strip it from
 * the return URL, so the secret never reaches a query string, the history or storage. The page
 * claims it once after sign-in; it survives in-app navigation (login, register, check-email) in
 * the same tab and is lost on reload. Only the latest fragment is kept.
 */
@Injectable({ providedIn: 'root' })
export class PendingFragment {
  private entry: PendingEntry | null = null;

  /** Keeps `fragment` for the page at `url` (query and fragment of `url` are ignored). */
  stash(url: string, fragment: string): void {
    if (fragment === '') {
      return;
    }
    this.entry = { path: pathOf(url), fragment };
  }

  /**
   * Returns the fragment stashed for the page at `url` and forgets it, or null when there is
   * none for that path. Query and fragment of `url` are ignored.
   */
  claim(url: string): string | null {
    const entry = this.entry;
    if (entry?.path !== pathOf(url)) {
      return null;
    }
    this.entry = null;
    return entry.fragment;
  }
}
