import { Injectable, signal } from '@angular/core';

/** Longest token accepted from a link; the server's limit is lower, so nothing valid is cut. */
const MAX_TOKEN_LENGTH = 512;

/**
 * Reads `token` from an invitation link's URL fragment (`#token=…`). Returns null when the
 * fragment has no usable token.
 */
export function tokenFromFragment(fragment: string | null): string | null {
  if (fragment === null || fragment === '') {
    return null;
  }
  const token = new URLSearchParams(fragment.replace(/^#/, '')).get('token')?.trim() ?? '';
  return token === '' || token.length > MAX_TOKEN_LENGTH ? null : token;
}

/**
 * Keeps the token of the invitation being accepted in memory only, so it survives signing in
 * within this tab without being written to storage, the address bar or the return URL.
 */
@Injectable({ providedIn: 'root' })
export class InvitationToken {
  private readonly value = signal<string | null>(null);

  readonly token = this.value.asReadonly();

  set(token: string): void {
    this.value.set(token);
  }

  clear(): void {
    this.value.set(null);
  }
}
