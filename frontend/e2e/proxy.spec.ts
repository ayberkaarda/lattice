import { expect, test, type Page } from '@playwright/test';

interface ProbeResult {
  readonly status: number;
  readonly body: string;
}

async function probe(page: Page, path: string): Promise<ProbeResult> {
  return page.evaluate(async (target) => {
    const response = await fetch(target, { cache: 'no-store' });
    return { status: response.status, body: await response.text() };
  }, path);
}

async function openSocket(page: Page, path: string): Promise<string> {
  return page.evaluate(
    (target) =>
      new Promise<string>((resolve, reject) => {
        const socket = new WebSocket(new URL(target, location.href.replace(/^http/, 'ws')));
        socket.addEventListener('message', (event) => {
          resolve(String(event.data));
          socket.close();
        });
        socket.addEventListener('error', () => {
          reject(new Error(`WebSocket to ${target} failed`));
        });
      }),
    path,
  );
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

for (const path of ['/api', '/api/v1/maps/1/?page=2', '/healthz', '/readyz?verbose=1', '/ws/x']) {
  test(`forwards ${path} to the backend`, async ({ page }) => {
    const result = await probe(page, path);

    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ stub: 'backend', method: 'GET', path });
  });
}

for (const path of ['/workspaces', '/apix', '/healthzz', '/config.json']) {
  test(`serves ${path} from the frontend, not the backend`, async ({ page }) => {
    const result = await probe(page, path);

    expect(result.status).toBe(200);
    expect(result.body).not.toContain('"stub":"backend"');
  });
}

test('forwards a WebSocket upgrade on a nested /ws path', async ({ page }) => {
  const message = await openSocket(page, '/ws/maps/1/');

  expect(JSON.parse(message)).toEqual({ stub: 'backend', path: '/ws/maps/1/' });
});
