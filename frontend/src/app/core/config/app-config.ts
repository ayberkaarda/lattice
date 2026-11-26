import { InjectionToken, type Provider } from '@angular/core';

/** Runtime settings read from `config.json` before the application bootstraps. */
export interface AppConfig {
  /** Base URL of the REST API, e.g. `/api/v1` behind the same-origin proxy. */
  readonly apiUrl: string;
  /** Base URL of the realtime WebSocket endpoint, e.g. `/ws`. */
  readonly wsUrl: string;
}

export const APP_CONFIG = new InjectionToken<AppConfig>('APP_CONFIG');

/** Path of the runtime config file, resolved against the document base URL. */
export const APP_CONFIG_PATH = 'config.json';

export class AppConfigError extends Error {
  override readonly name = 'AppConfigError';
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

function readRequiredString(record: Readonly<Record<string, unknown>>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AppConfigError(`Runtime config key "${key}" must be a non-empty string.`);
  }
  return value;
}

/** Validates an untrusted JSON value and maps it to a typed {@link AppConfig}. */
export function parseAppConfig(raw: unknown): AppConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new AppConfigError('Runtime config must be a JSON object.');
  }
  const record = raw as Readonly<Record<string, unknown>>;
  return {
    apiUrl: readRequiredString(record, 'API_URL'),
    wsUrl: readRequiredString(record, 'WS_URL'),
  };
}

const defaultFetch: FetchFn = (input, init) => globalThis.fetch(input, init);

/** Fetches and validates the runtime config. Rejects with {@link AppConfigError} on any problem. */
export async function loadAppConfig(
  fetchFn: FetchFn = defaultFetch,
  path: string = APP_CONFIG_PATH,
): Promise<AppConfig> {
  const response = await fetchFn(path, {
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    throw new AppConfigError(
      `Failed to load runtime config from "${path}": HTTP ${String(response.status)}.`,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new AppConfigError(`Runtime config at "${path}" is not valid JSON.`);
  }
  return parseAppConfig(body);
}

export function provideAppConfig(config: AppConfig): Provider {
  return { provide: APP_CONFIG, useValue: config };
}
