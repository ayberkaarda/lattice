import { DOCUMENT } from '@angular/common';
import {
  type ApplicationConfig,
  CSP_NONCE,
  inject,
  provideBrowserGlobalErrorListeners,
  provideZonelessChangeDetection,
} from '@angular/core';
import { provideRouter, withComponentInputBinding } from '@angular/router';

import { routes } from './app.routes';
import { provideAuth } from './core/auth/provide-auth';
import { type AppConfig, provideAppConfig } from './core/config/app-config';
import { provideApi } from './core/http/provide-api';

/**
 * The per-response style nonce. The edge server stamps it into `<app-root ngCspNonce="…">`
 * and allows only `<style>` elements that carry it, so every style Angular and the CDK add at
 * runtime must use it. Returns null when the page was served without one (development server).
 */
export function readCspNonce(document: Document): string | null {
  const nonce = document.querySelector('app-root')?.getAttribute('ngCspNonce');
  return nonce !== null && nonce !== undefined && nonce !== '' ? nonce : null;
}

/** Builds the root providers once the runtime config is known. */
export function createAppConfig(runtimeConfig: AppConfig): ApplicationConfig {
  return {
    providers: [
      provideBrowserGlobalErrorListeners(),
      provideZonelessChangeDetection(),
      { provide: CSP_NONCE, useFactory: () => readCspNonce(inject(DOCUMENT)) },
      provideRouter(routes, withComponentInputBinding()),
      provideAppConfig(runtimeConfig),
      provideApi(),
      provideAuth(),
    ],
  };
}
