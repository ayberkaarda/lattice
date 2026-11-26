import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env['E2E_PORT'] ?? '4300');
const stubPort = Number(process.env['E2E_STUB_PORT'] ?? '4301');
const baseURL = `http://127.0.0.1:${String(port)}`;
const stubURL = `http://127.0.0.1:${String(stubPort)}`;
const isCi = Boolean(process.env['CI']);

/**
 * The e2e server uses the real proxy rules from proxy.conf.json, with every target pointed at
 * the stub backend so that forwarding can be asserted without a running backend.
 */
function writeE2eProxyConfig(): string {
  const rules = JSON.parse(readFileSync('proxy.conf.json', 'utf8')) as Record<
    string,
    Record<string, unknown>
  >;
  const rewritten = Object.fromEntries(
    Object.entries(rules).map(([pattern, rule]) => [pattern, { ...rule, target: stubURL }]),
  );
  const file = join(tmpdir(), `lattice-e2e-proxy-${String(port)}.json`);
  writeFileSync(file, JSON.stringify(rewritten, null, 2));
  return file;
}

export default defineConfig({
  testDir: './e2e',
  // The full-stack suite has its own config and needs the compose test stack.
  testIgnore: '**/fullstack/**',
  fullyParallel: true,
  forbidOnly: isCi,
  retries: isCi ? 1 : 0,
  reporter: isCi ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL,
    headless: true,
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], headless: true },
    },
  ],
  webServer: [
    {
      command: `node e2e/support/stub-backend.ts ${String(stubPort)}`,
      url: `${stubURL}/healthz`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      command: `npx ng serve --configuration development --host 127.0.0.1 --port ${String(port)} --proxy-config "${writeE2eProxyConfig()}"`,
      url: `${baseURL}/config.json`,
      reuseExistingServer: false,
      timeout: 180_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
  ],
});
