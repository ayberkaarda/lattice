import { HttpClient } from '@angular/common/http';
import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';

import { provideApiTesting } from '../testing/http-testing';
import { ApiError } from './api-error';
import { API_RETRY_POLICY } from './problem-details.interceptor';

const problem = (reason: string, status: number) => ({
  type: 'urn:lattice:problem:x',
  title: 'Problem',
  status,
  detail: `Failed with ${reason}`,
  reason,
});

function setup() {
  TestBed.configureTestingModule({ providers: provideApiTesting() });
  return { http: TestBed.inject(HttpClient), backend: TestBed.inject(HttpTestingController) };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('problemDetailsInterceptor', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('turns a Problem Details response into an ApiError', async () => {
    const { http, backend } = setup();
    const result = firstValueFrom(http.post('/api/v1/workspaces/', { name: 'x' }));

    backend
      .expectOne('/api/v1/workspaces/')
      .flush(problem('EMAIL_NOT_VERIFIED', 403), { status: 403, statusText: 'Forbidden' });

    const error: unknown = await result.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).reason).toBe('EMAIL_NOT_VERIFIED');
    expect((error as ApiError).status).toBe(403);
  });

  it('retries a safe API request after 503 and returns the later success', async () => {
    const { http, backend } = setup();
    const result = firstValueFrom(http.get<{ ok: boolean }>('/api/v1/workspaces/'));

    backend
      .expectOne('/api/v1/workspaces/')
      .flush(problem('SERVICE_UNAVAILABLE', 503), { status: 503, statusText: 'Unavailable' });
    await flushMicrotasks();
    backend.expectOne('/api/v1/workspaces/').flush(null, { status: 0, statusText: 'Network' });
    await flushMicrotasks();
    backend.expectOne('/api/v1/workspaces/').flush({ ok: true });

    await expect(result).resolves.toEqual({ ok: true });
  });

  it('gives up after the configured number of retries', async () => {
    const { http, backend } = setup();
    const result = firstValueFrom(http.get('/api/v1/workspaces/')).catch(
      (caught: unknown) => caught,
    );

    for (let attempt = 0; attempt < 3; attempt += 1) {
      backend
        .expectOne('/api/v1/workspaces/')
        .flush(problem('SERVICE_UNAVAILABLE', 503), { status: 503, statusText: 'Unavailable' });
      await flushMicrotasks();
    }

    await expect(result).resolves.toMatchObject({ reason: 'SERVICE_UNAVAILABLE', status: 503 });
  });

  it('does not retry an error that is not retryable', async () => {
    const { http, backend } = setup();
    const result = firstValueFrom(http.get('/api/v1/workspaces/missing/'));

    backend
      .expectOne('/api/v1/workspaces/missing/')
      .flush(problem('NOT_FOUND', 404), { status: 404, statusText: 'Not Found' });

    await expect(result).rejects.toMatchObject({ reason: 'NOT_FOUND' });
  });

  it('never retries writes or requests outside the API', async () => {
    const { http, backend } = setup();
    const write = firstValueFrom(http.post('/api/v1/workspaces/', { name: 'x' }));
    const outside = firstValueFrom(http.get('/assets/data.json'));

    backend
      .expectOne('/api/v1/workspaces/')
      .flush(problem('SERVICE_UNAVAILABLE', 503), { status: 503, statusText: 'Unavailable' });
    backend
      .expectOne('/assets/data.json')
      .flush('busy', { status: 503, statusText: 'Unavailable' });

    await expect(write).rejects.toMatchObject({ reason: 'SERVICE_UNAVAILABLE' });
    await expect(outside).rejects.toMatchObject({ reason: 'SERVICE_UNAVAILABLE' });
  });
});

describe('API_RETRY_POLICY', () => {
  it('backs off exponentially by default', () => {
    TestBed.configureTestingModule({});
    const policy = TestBed.inject(API_RETRY_POLICY);

    expect(policy.retries).toBe(2);
    expect([1, 2, 3].map((attempt) => policy.delayMs(attempt))).toEqual([500, 1000, 2000]);
  });
});
