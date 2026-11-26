import { Location } from '@angular/common';
import { afterNextRender, DestroyRef, inject } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import { filter, take } from 'rxjs';

/** Longest token the server accepts. */
export const TOKEN_MAX_LENGTH = 128;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/u;

/**
 * Reads the one-time token from a URL fragment such as `token=abc`. Email links carry tokens
 * in the fragment so that they never reach a server log or a Referer header. Returns null when
 * the fragment has no well-formed token.
 */
export function readFragmentToken(fragment: string | null | undefined): string | null {
  if (!fragment) {
    return null;
  }
  const token = new URLSearchParams(fragment).get('token')?.trim() ?? '';
  return token.length > 0 && token.length <= TOKEN_MAX_LENGTH && TOKEN_PATTERN.test(token)
    ? token
    : null;
}

/**
 * Removes the fragment (and so the token) from the address bar and the history entry once the
 * current navigation has finished, without a new navigation. The page keeps the token in memory.
 * Call it from an injection context.
 */
export function dropUrlFragment(): void {
  const router = inject(Router);
  const location = inject(Location);
  const strip = (): void => {
    const tree = router.parseUrl(router.url);
    if (tree.fragment !== null) {
      tree.fragment = null;
      location.replaceState(router.serializeUrl(tree));
    }
  };
  if (router.currentNavigation() === null) {
    afterNextRender(strip);
    return;
  }
  const subscription = router.events
    .pipe(
      filter((event) => event instanceof NavigationEnd),
      take(1),
    )
    .subscribe(strip);
  inject(DestroyRef).onDestroy(() => {
    subscription.unsubscribe();
  });
}
