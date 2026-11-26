import { TestBed } from '@angular/core/testing';

import {
  APP_CONFIG,
  APP_CONFIG_PATH,
  AppConfigError,
  type FetchFn,
  loadAppConfig,
  parseAppConfig,
  provideAppConfig,
} from './app-config';

const validConfig = { API_URL: '/api/v1', WS_URL: '/ws' };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('parseAppConfig', () => {
  it('maps the JSON keys to a typed config', () => {
    expect(parseAppConfig(validConfig)).toEqual({ apiUrl: '/api/v1', wsUrl: '/ws' });
  });

  it.each([null, 'text', 42, ['/api/v1', '/ws']])('rejects a non-object value (%j)', (raw) => {
    expect(() => parseAppConfig(raw)).toThrow(AppConfigError);
  });

  it.each([
    [{ WS_URL: '/ws' }, 'API_URL'],
    [{ API_URL: '/api/v1' }, 'WS_URL'],
    [{ API_URL: '   ', WS_URL: '/ws' }, 'API_URL'],
    [{ API_URL: '/api/v1', WS_URL: 7 }, 'WS_URL'],
  ])('rejects a missing or invalid key (%j)', (raw, key) => {
    expect(() => parseAppConfig(raw)).toThrow(`Runtime config key "${key}"`);
  });
});

describe('loadAppConfig', () => {
  it('fetches the config file without caching and returns the parsed config', async () => {
    const fetchFn = vi.fn<FetchFn>().mockResolvedValue(jsonResponse(validConfig));

    await expect(loadAppConfig(fetchFn)).resolves.toEqual({ apiUrl: '/api/v1', wsUrl: '/ws' });
    expect(fetchFn).toHaveBeenCalledWith(APP_CONFIG_PATH, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
  });

  it('uses the global fetch by default', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ API_URL: '/api', WS_URL: '/socket' }));
    try {
      await expect(loadAppConfig()).resolves.toEqual({ apiUrl: '/api', wsUrl: '/socket' });
      expect(fetchSpy).toHaveBeenCalledWith(APP_CONFIG_PATH, expect.any(Object));
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('rejects when the server answers with an error status', async () => {
    const fetchFn = vi.fn<FetchFn>().mockResolvedValue(jsonResponse({}, 404));

    await expect(loadAppConfig(fetchFn, 'missing.json')).rejects.toThrow(
      'Failed to load runtime config from "missing.json": HTTP 404.',
    );
  });

  it('rejects when the body is not JSON', async () => {
    const fetchFn = vi.fn<FetchFn>().mockResolvedValue(new Response('<html></html>'));

    await expect(loadAppConfig(fetchFn)).rejects.toThrow('is not valid JSON');
  });

  it('rejects when the JSON does not match the expected shape', async () => {
    const fetchFn = vi.fn<FetchFn>().mockResolvedValue(jsonResponse({ API_URL: '/api/v1' }));

    await expect(loadAppConfig(fetchFn)).rejects.toBeInstanceOf(AppConfigError);
  });
});

describe('provideAppConfig', () => {
  it('exposes the config through the APP_CONFIG token', () => {
    const config = { apiUrl: '/api/v1', wsUrl: '/ws' };
    TestBed.configureTestingModule({ providers: [provideAppConfig(config)] });

    expect(TestBed.inject(APP_CONFIG)).toBe(config);
  });
});
