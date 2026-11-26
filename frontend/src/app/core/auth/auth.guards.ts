import { inject } from '@angular/core';
import {
  type ActivatedRouteSnapshot,
  type CanActivateFn,
  type CanMatchFn,
  type Route,
  type Routes,
  Router,
  type RouterStateSnapshot,
  type UrlSegment,
  type UrlTree,
} from '@angular/router';

import { AUTH_PATHS, RETURN_URL_PARAM, safeReturnUrl } from './auth-routes';
import { AuthStore } from './auth.store';
import { PendingFragment } from './pending-fragment';

/** A guard usable both as `canMatch` (keeps lazy chunks unloaded) and as `canActivate`. */
export type SessionGuard = CanMatchFn & CanActivateFn;

/**
 * The URL the user tried to open, without its fragment. A fragment (such as `#token=` from an
 * invitation link) is stashed in {@link PendingFragment} instead, so no secret ends up in the
 * `returnUrl` query parameter or the history.
 */
function attemptedUrl(
  router: Router,
  pending: PendingFragment,
  target: UrlSegment[] | RouterStateSnapshot,
): string {
  let tree: UrlTree;
  if (!Array.isArray(target)) {
    tree = router.parseUrl(target.url);
  } else {
    const navigation = router.currentNavigation();
    tree = router.parseUrl(
      navigation === null
        ? `/${target.map((segment) => segment.path).join('/')}`
        : router.serializeUrl(navigation.extractedUrl),
    );
  }
  const fragment = tree.fragment;
  tree.fragment = null;
  const url = router.serializeUrl(tree);
  if (fragment !== null) {
    pending.stash(url, fragment);
  }
  return url;
}

function loginTree(router: Router, returnUrl: string): UrlTree {
  return router.createUrlTree([AUTH_PATHS.login], {
    queryParams: { [RETURN_URL_PARAM]: safeReturnUrl(returnUrl) },
  });
}

/** Lets signed-in users through; everyone else goes to the login page with a return URL. */
export const authGuard: SessionGuard = async (
  _route: Route | ActivatedRouteSnapshot,
  target: UrlSegment[] | RouterStateSnapshot,
) => {
  const auth = inject(AuthStore);
  const router = inject(Router);
  const pending = inject(PendingFragment);
  await auth.whenRestored();
  return auth.isAuthenticated() ? true : loginTree(router, attemptedUrl(router, pending, target));
};

/** Lets signed-out visitors through; signed-in users go to the home page. */
export const guestGuard: SessionGuard = async () => {
  const auth = inject(AuthStore);
  const router = inject(Router);
  await auth.whenRestored();
  return auth.isAuthenticated() ? router.parseUrl(AUTH_PATHS.home) : true;
};

/**
 * Lets signed-in users with a verified email address through. An unverified profile is
 * reloaded once first; users who are still unverified go to the verification page, signed-out
 * visitors to the login page.
 */
export const verifiedGuard: SessionGuard = async (
  _route: Route | ActivatedRouteSnapshot,
  target: UrlSegment[] | RouterStateSnapshot,
) => {
  const auth = inject(AuthStore);
  const router = inject(Router);
  const pending = inject(PendingFragment);
  await auth.whenRestored();
  if (!auth.isAuthenticated()) {
    return loginTree(router, attemptedUrl(router, pending, target));
  }
  if (!auth.isVerified()) {
    // The address may have been confirmed in another tab or on another device.
    await auth.reloadProfile().catch(() => null);
  }
  return auth.isVerified() ? true : router.parseUrl(AUTH_PATHS.verifyEmail);
};

/**
 * Puts `guard` in front of each route's own `canMatch` guards. Used in `app.routes.ts` to group
 * lazy pages by access level; a page that fails the guard never loads its chunk.
 */
export function guarded(routes: Routes, guard: SessionGuard): Routes {
  return routes.map((route) => ({ ...route, canMatch: [guard, ...(route.canMatch ?? [])] }));
}
