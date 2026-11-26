import { HttpClient } from '@angular/common/http';
import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';

import { AuthStore } from '../auth/auth.store';
import { accessToken, problemBody, signIn } from '../testing/auth-fixtures';
import { provideApiTesting, settle } from '../testing/http-testing';
import { bearerWithoutRefresh, withoutBearer } from './api-context';

function setup() {
  TestBed.configureTestingModule({ providers: provideApiTesting() });
  return {
    http: TestBed.inject(HttpClient),
    backend: TestBed.inject(HttpTestingController),
    store: TestBed.inject(AuthStore),
  };
}

const unauthorized = { status: 401, statusText: 'Unauthorized' };

describe('authInterceptor', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('attaches the bearer token to API requests', async () => {
    const { http, backend, store } = setup();
    await signIn(store, backend);

    const result = firstValueFrom(http.get('/api/v1/workspaces/'));
    const request = backend.expectOne('/api/v1/workspaces/');
    expect(request.request.headers.get('Authorization')).toBe('Bearer token-1');
    request.flush({ next: null, previous: null, results: [] });
    await result;
  });

  it.each([
    'https://evil.example/api/v1/workspaces/',
    '//evil.example/api/v1/workspaces/',
    'http://localhost.evil.example/api/v1/workspaces/',
    '/config.json',
    '/api/v10/workspaces/',
  ])('never sends the bearer token to %s', async (url) => {
    const { http, backend, store } = setup();
    await signIn(store, backend);

    const result = firstValueFrom(http.get(url));
    const request = backend.expectOne(url);
    expect(request.request.headers.has('Authorization')).toBe(false);
    request.flush({});
    await result;
  });

  it('does not refresh when a foreign origin answers 401', async () => {
    const { http, backend, store } = setup();
    await signIn(store, backend);

    const result = firstValueFrom(http.get('https://evil.example/api/v1/me/'));
    backend.expectOne('https://evil.example/api/v1/me/').flush(null, unauthorized);

    await expect(result).rejects.toMatchObject({ status: 401 });
    backend.expectNone('/api/v1/auth/refresh/');
  });

  it('sends no token on requests marked as unauthenticated', async () => {
    const { http, backend, store } = setup();
    await signIn(store, backend);

    const result = firstValueFrom(
      http.post('/api/v1/auth/register/', {}, { context: withoutBearer() }),
    );
    const request = backend.expectOne('/api/v1/auth/register/');
    expect(request.request.headers.has('Authorization')).toBe(false);
    request.flush({ detail: 'ok' }, { status: 202, statusText: 'Accepted' });
    await result;
  });

  it('sends API requests without a token while signed out and does not refresh on 401', async () => {
    const { http, backend } = setup();

    const result = firstValueFrom(http.get('/api/v1/workspaces/'));
    const request = backend.expectOne('/api/v1/workspaces/');
    expect(request.request.headers.has('Authorization')).toBe(false);
    request.flush(problemBody('NOT_AUTHENTICATED', 401), unauthorized);

    await expect(result).rejects.toMatchObject({ reason: 'NOT_AUTHENTICATED' });
    backend.expectNone('/api/v1/auth/refresh/');
  });

  it('refreshes once for concurrent 401s and retries every request with the new token', async () => {
    const { http, backend, store } = setup();
    await signIn(store, backend);

    const urls = ['/api/v1/workspaces/', '/api/v1/auth/me/', '/api/v1/workspaces/team/'];
    const results = urls.map((url) => firstValueFrom(http.get(url)));
    for (const url of urls) {
      backend.expectOne(url).flush(problemBody('AUTHENTICATION_FAILED', 401), unauthorized);
    }
    await settle();

    const refreshes = backend.match('/api/v1/auth/refresh/');
    expect(refreshes).toHaveLength(1);
    const [refresh] = refreshes;
    expect(refresh?.request.headers.get('X-Lattice-CSRF')).toBe('1');
    expect(refresh?.request.headers.has('Authorization')).toBe(false);
    refresh?.flush(accessToken('token-2'));
    await settle();

    for (const url of urls) {
      const retried = backend.expectOne(url);
      expect(retried.request.headers.get('Authorization')).toBe('Bearer token-2');
      retried.flush({ url });
    }
    await expect(Promise.all(results)).resolves.toEqual(urls.map((url) => ({ url })));
    expect(store.accessToken()).toBe('token-2');
  });

  it('holds new requests until a refresh in flight has finished', async () => {
    const { http, backend, store } = setup();
    await signIn(store, backend);

    const first = firstValueFrom(http.get('/api/v1/workspaces/'));
    backend
      .expectOne('/api/v1/workspaces/')
      .flush(problemBody('AUTHENTICATION_FAILED', 401), unauthorized);
    await settle();
    const refresh = backend.expectOne('/api/v1/auth/refresh/');

    const later = firstValueFrom(http.get('/api/v1/auth/me/'));
    backend.expectNone('/api/v1/auth/me/');
    refresh.flush(accessToken('token-2'));
    await settle();

    backend.expectOne('/api/v1/workspaces/').flush({});
    const held = backend.expectOne('/api/v1/auth/me/');
    expect(held.request.headers.get('Authorization')).toBe('Bearer token-2');
    held.flush({});
    await Promise.all([first, later]);
  });

  it('retries only once when the new token is rejected too', async () => {
    const { http, backend, store } = setup();
    await signIn(store, backend);

    const result = firstValueFrom(http.get('/api/v1/workspaces/'));
    backend
      .expectOne('/api/v1/workspaces/')
      .flush(problemBody('AUTHENTICATION_FAILED', 401), unauthorized);
    await settle();
    backend.expectOne('/api/v1/auth/refresh/').flush(accessToken('token-2'));
    await settle();
    backend
      .expectOne('/api/v1/workspaces/')
      .flush(problemBody('AUTHENTICATION_FAILED', 401), unauthorized);

    await expect(result).rejects.toMatchObject({ reason: 'AUTHENTICATION_FAILED' });
    backend.expectNone('/api/v1/auth/refresh/');
  });

  it('ends the session and fails the request when the refresh is rejected', async () => {
    const { http, backend, store } = setup();
    await signIn(store, backend);

    const result = firstValueFrom(http.get('/api/v1/workspaces/'));
    backend
      .expectOne('/api/v1/workspaces/')
      .flush(problemBody('AUTHENTICATION_FAILED', 401), unauthorized);
    await settle();
    backend
      .expectOne('/api/v1/auth/refresh/')
      .flush(problemBody('AUTHENTICATION_FAILED', 401), unauthorized);

    await expect(result).rejects.toMatchObject({ reason: 'AUTHENTICATION_FAILED', status: 401 });
    expect(store.status()).toBe('anonymous');
    expect(store.user()).toBeNull();
    expect(store.accessToken()).toBeNull();
  });

  it('passes other errors through without refreshing', async () => {
    const { http, backend, store } = setup();
    await signIn(store, backend);

    const result = firstValueFrom(http.get('/api/v1/workspaces/team/'));
    backend
      .expectOne('/api/v1/workspaces/team/')
      .flush(problemBody('NOT_FOUND', 404), { status: 404, statusText: 'Not Found' });

    await expect(result).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    backend.expectNone('/api/v1/auth/refresh/');
  });
  it('sends the token but never refreshes a no-refresh request', async () => {
    const { http, backend, store } = setup();
    await signIn(store, backend);

    const result = firstValueFrom(
      http.post('/api/v1/auth/password/change/', {}, { context: bearerWithoutRefresh() }),
    );
    const request = backend.expectOne('/api/v1/auth/password/change/');
    expect(request.request.headers.get('Authorization')).toBe('Bearer token-1');
    request.flush(problemBody('AUTHENTICATION_FAILED', 401), unauthorized);

    await expect(result).rejects.toMatchObject({ reason: 'AUTHENTICATION_FAILED' });
    backend.expectNone('/api/v1/auth/refresh/');
  });
});
