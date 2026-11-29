import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

// Canvas-dependent specs run in headless Chromium; everything else stays in jsdom (`npm test`).
export default defineConfig({
  test: {
    include: ['src/**/*.browser.spec.ts'],
    globals: true,
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: 'chromium' }],
    },
  },
});
