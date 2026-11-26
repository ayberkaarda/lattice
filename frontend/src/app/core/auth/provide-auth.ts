import {
  DestroyRef,
  type EnvironmentProviders,
  inject,
  makeEnvironmentProviders,
  provideAppInitializer,
} from '@angular/core';
import { Router } from '@angular/router';

import { AUTH_PATHS, RETURN_URL_PARAM, safeReturnUrl } from './auth-routes';
import { AuthStore } from './auth.store';

/**
 * Starts the silent session restore when the app starts (without delaying the first render;
 * guards wait for it) and sends the user to the login page when the session ends.
 */
export function provideAuth(): EnvironmentProviders {
  return makeEnvironmentProviders([
    provideAppInitializer(() => {
      const auth = inject(AuthStore);
      const router = inject(Router);
      const subscription = auth.sessionEnded$.subscribe((cause) => {
        const queryParams =
          cause === 'logout' ? {} : { [RETURN_URL_PARAM]: safeReturnUrl(router.url) };
        void router.navigate([AUTH_PATHS.login], { queryParams });
      });
      inject(DestroyRef).onDestroy(() => {
        subscription.unsubscribe();
      });
      void auth.restoreSession();
    }),
  ]);
}
