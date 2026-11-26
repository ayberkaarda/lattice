import { inject } from '@angular/core';
import {
  type RedirectFunction,
  Router,
  type Routes,
  type UrlCreationOptions,
} from '@angular/router';

import { AUTH_PATHS } from './core/auth/auth-routes';
import { authGuard, guarded, guestGuard, verifiedGuard } from './core/auth/auth.guards';
import { AuthStore } from './core/auth/auth.store';
import { AUTH_SCREENS } from './features/auth/auth-paths';

const appName = $localize`:@@title.app:Lattice`;

function pageTitle(page: string): string {
  return $localize`:@@title.page:${page}:PAGE: – ${appName}:APP:`;
}

/**
 * Sends a short or legacy path (such as the guards' `/login`) to the screen that serves it,
 * keeping the query (`returnUrl`) and the fragment (`#token=`).
 */
export function redirectKeepingState(target: string): RedirectFunction {
  return ({ queryParams, fragment }) => {
    const options: UrlCreationOptions =
      fragment === null ? { queryParams } : { queryParams, fragment };
    return inject(Router).createUrlTree([target], options);
  };
}

/** `/` opens the workspace list for a signed-in user and the sign-in page for everyone else. */
export const landingRedirect: RedirectFunction = async () => {
  const auth = inject(AuthStore);
  await auth.whenRestored();
  return auth.isAuthenticated() ? AUTH_PATHS.home : AUTH_SCREENS.login;
};

/** Pages for signed-out visitors only (sign in, register, password reset). */
export const guestPages: Routes = [
  {
    path: 'auth/login',
    title: pageTitle($localize`:@@title.login:Sign in`),
    loadComponent: () => import('./features/auth/login/login-page').then((m) => m.LoginPage),
  },
  {
    path: 'auth/register',
    title: pageTitle($localize`:@@title.register:Create your account`),
    loadComponent: () =>
      import('./features/auth/register/register-page').then((m) => m.RegisterPage),
  },
  {
    path: 'auth/check-email',
    title: pageTitle($localize`:@@title.checkEmail:Check your inbox`),
    loadComponent: () =>
      import('./features/auth/register/check-email-page').then((m) => m.CheckEmailPage),
  },
  {
    path: 'auth/forgot-password',
    title: pageTitle($localize`:@@title.forgotPassword:Reset your password`),
    loadComponent: () =>
      import('./features/auth/password/forgot-password-page').then((m) => m.ForgotPasswordPage),
  },
];

/** Pages that need a session but not a verified email (profile, invitation links). */
export const sessionPages: Routes = [
  {
    path: 'account',
    title: pageTitle($localize`:@@title.account:Account settings`),
    loadComponent: () => import('./features/auth/account/account-page').then((m) => m.AccountPage),
  },
  {
    // Invitation links carry `#token=`. The page needs a session (not a verified email, so an
    // unverified invitee sees why accepting must wait). For a signed-out visitor the guard keeps
    // the fragment in memory (`PendingFragment`) and sends a token-free `returnUrl` to sign-in;
    // after sign-in (or registration and the inbox page) in the same tab the page claims it.
    path: 'invitations/accept',
    loadChildren: () =>
      import('./features/workspaces/invitation.routes').then((m) => m.INVITATION_ROUTES),
  },
];

/** Pages that need a session with a verified email (workspaces, members, invitations, maps). */
export const verifiedPages: Routes = [
  {
    path: 'workspaces',
    loadChildren: () =>
      import('./features/workspaces/workspaces.routes').then((m) => m.WORKSPACES_ROUTES),
  },
];

/** Pages open to everyone (email links, redirects and the not-found page, which stays last). */
export const publicPages: Routes = [
  { path: '', pathMatch: 'full', redirectTo: landingRedirect },
  { path: 'login', pathMatch: 'full', redirectTo: redirectKeepingState(AUTH_SCREENS.login) },
  {
    path: 'verify-email',
    pathMatch: 'full',
    redirectTo: redirectKeepingState(AUTH_SCREENS.verifyEmail),
  },
  {
    path: 'auth/verify-email',
    title: pageTitle($localize`:@@title.verifyEmail:Confirm your email address`),
    loadComponent: () =>
      import('./features/auth/verify-email/verify-email-page').then((m) => m.VerifyEmailPage),
  },
  {
    path: 'auth/reset-password',
    title: pageTitle($localize`:@@title.resetPassword:Choose a new password`),
    loadComponent: () =>
      import('./features/auth/password/reset-password-page').then((m) => m.ResetPasswordPage),
  },
  {
    path: '**',
    title: pageTitle($localize`:@@title.notFound:Page not found`),
    loadComponent: () =>
      import('./features/auth/not-found/not-found-page').then((m) => m.NotFoundPage),
  },
];

export const routes: Routes = [
  ...guarded(guestPages, guestGuard),
  ...guarded(sessionPages, authGuard),
  ...guarded(verifiedPages, verifiedGuard),
  ...publicPages,
];
