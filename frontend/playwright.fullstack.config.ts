import { defineConfig, devices } from '@playwright/test';

const baseURL = process.env['E2E_BASE_URL'] ?? 'https://localhost:58443';

/**
 * Full-stack tests: a headless browser against the real test stack through the nginx edge
 * (compose.test.yaml, self-signed certificate), with emails read from the Mailpit API.
 * Start the stack first (`uv run tasks.py e2e-fullstack` builds, runs and removes it).
 * Tests run one at a time because the stack's rate limits and mailbox are shared.
 */
export default defineConfig({
  testDir: './e2e/fullstack',
  outputDir: './test-results/fullstack',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env['CI']),
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  // One baseline for every platform: the screenshot assertions compare downscaled images with a
  // tolerance, so they do not depend on per-platform glyph rasterisation.
  snapshotPathTemplate: '{testDir}/__screenshots__/{testFilePath}/{arg}{ext}',
  reporter: process.env['CI']
    ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report/fullstack' }]]
    : [['list']],
  use: {
    baseURL,
    headless: true,
    ignoreHTTPSErrors: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'fullstack', use: { ...devices['Desktop Chrome'], headless: true } }],
});
