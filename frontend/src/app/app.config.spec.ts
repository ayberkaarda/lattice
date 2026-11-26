import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { CSP_NONCE } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { createAppConfig, readCspNonce } from './app.config';
import { routes } from './app.routes';
import { AuthStore } from './core/auth/auth.store';
import { APP_CONFIG } from './core/config/app-config';

describe('createAppConfig', () => {
  it('provides the runtime config, the routes, the API layer and the session restore', async () => {
    const runtimeConfig = { apiUrl: '/api/v1', wsUrl: '/ws' };
    TestBed.configureTestingModule({
      providers: [...createAppConfig(runtimeConfig).providers, provideHttpClientTesting()],
    });

    expect(TestBed.inject(APP_CONFIG)).toBe(runtimeConfig);
    expect(TestBed.inject(Router).config).toEqual(routes);
    expect(TestBed.inject(AuthStore).status()).toBe('restoring');

    await Promise.resolve();
    const backend = TestBed.inject(HttpTestingController);
    const refresh = backend.expectOne('/api/v1/auth/refresh/');
    expect(refresh.request.headers.get('X-Lattice-CSRF')).toBe('1');
    refresh.flush(null, { status: 401, statusText: 'Unauthorized' });
    await TestBed.inject(AuthStore).whenRestored();

    expect(TestBed.inject(AuthStore).status()).toBe('anonymous');
    backend.verify();
  });
});

describe('CSP style nonce', () => {
  afterEach(() => {
    document.querySelector('app-root')?.remove();
  });

  function stampRoot(nonce: string | null): void {
    const root = document.createElement('app-root');
    if (nonce !== null) {
      root.setAttribute('ngCspNonce', nonce);
    }
    document.body.append(root);
  }

  it('reads the nonce the edge stamped on the root element', () => {
    stampRoot('3f2a9c');

    expect(readCspNonce(document)).toBe('3f2a9c');
  });

  it.each([null, ''])('is null without a usable nonce (%j)', (nonce) => {
    stampRoot(nonce);

    expect(readCspNonce(document)).toBeNull();
  });

  it('is null when there is no root element', () => {
    expect(readCspNonce(document)).toBeNull();
  });

  it('provides it as CSP_NONCE for runtime styles', () => {
    stampRoot('nonce-value');
    TestBed.configureTestingModule({
      providers: [
        ...createAppConfig({ apiUrl: '/api/v1', wsUrl: '/ws' }).providers,
        provideHttpClientTesting(),
      ],
    });

    expect(TestBed.inject(CSP_NONCE)).toBe('nonce-value');
  });
});
