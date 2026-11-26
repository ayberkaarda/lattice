import {
  type HttpTestingController,
  type TestRequest,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { type EnvironmentProviders, type Provider } from '@angular/core';

import { SESSION_CHANNEL_FACTORY, SESSION_LOCK_MANAGER } from '../auth/session-sync';
import { provideAppConfig } from '../config/app-config';
import { API_RETRY_POLICY } from '../http/problem-details.interceptor';
import { provideApi } from '../http/provide-api';
import { FakeChannelHub, FakeLockManager } from './session-fakes';

export interface ApiTestingOptions {
  readonly locks?: FakeLockManager;
  readonly hub?: FakeChannelHub;
}

/**
 * Providers for tests of the HTTP and auth layers: the real interceptors over the testing
 * backend, retries without delay, and in-memory tab coordination.
 */
export function provideApiTesting(
  options: ApiTestingOptions = {},
): (Provider | EnvironmentProviders)[] {
  const hub = options.hub ?? new FakeChannelHub();
  return [
    provideAppConfig({ apiUrl: '/api/v1', wsUrl: '/ws' }),
    provideApi(),
    provideHttpClientTesting(),
    { provide: API_RETRY_POLICY, useValue: { retries: 2, delayMs: () => 0 } },
    { provide: SESSION_LOCK_MANAGER, useValue: options.locks ?? new FakeLockManager() },
    { provide: SESSION_CHANNEL_FACTORY, useValue: () => hub.open() },
  ];
}

/** Lets pending promise continuations and queued microtasks run. */
export async function settle(rounds = 10): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await Promise.resolve();
  }
}

/**
 * Waits until exactly one request for `url` is open and returns it. Auth calls that change the
 * refresh cookie (login, logout, password change) start only after the cross-tab session lock is
 * granted, which takes a few microtasks, so tests must not expect them synchronously. Fails like
 * `expectOne` when the request does not appear within `rounds` microtasks.
 */
export async function expectRequest(
  backend: HttpTestingController,
  url: string,
  rounds = 50,
): Promise<TestRequest> {
  for (let round = 0; round < rounds; round += 1) {
    const open = backend.match(url);
    if (open.length > 1) {
      throw new Error(`Expected one open request for ${url}, found ${String(open.length)}.`);
    }
    const [request] = open;
    if (request !== undefined) {
      return request;
    }
    await Promise.resolve();
  }
  return backend.expectOne(url);
}
