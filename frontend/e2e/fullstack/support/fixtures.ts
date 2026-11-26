import { type BrowserContext, expect, test as base } from '@playwright/test';

import { BASE_URL } from './env';
import { Mailbox } from './mail';
import { resetRateLimits } from './throttle';

/**
 * Collects browser-side problems from every page of a context: console errors
 * (which include CSP violations), uncaught exceptions, server errors (5xx) and
 * HTML documents served without the script policy. Requests that fail with 4xx
 * are an expected part of several flows, so the browser's generic
 * "Failed to load resource" line is not counted.
 */
function watch(context: BrowserContext, problems: string[]): void {
  void context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      console.error(
        `CSP violation: ${event.violatedDirective} blocked ${event.blockedURI || 'inline'}`,
      );
    });
  });
  context.on('page', (page) => {
    page.on('console', (message) => {
      if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) {
        problems.push(`console error at ${page.url()}: ${message.text()}`);
      }
    });
    page.on('pageerror', (error) => {
      problems.push(`uncaught exception at ${page.url()}: ${error.message}`);
    });
    page.on('response', (response) => {
      const path = new URL(response.url()).pathname;
      if (response.status() >= 500) {
        problems.push(`${String(response.status())} for ${response.request().method()} ${path}`);
      }
      if (response.request().resourceType() === 'document') {
        const policy = response.headers()['content-security-policy'] ?? '';
        if (!policy.includes("script-src 'self'") || policy.includes('unsafe')) {
          problems.push(`document ${path} has policy: ${policy}`);
        }
      }
    });
  });
}

interface Fixtures {
  /** Problems seen by any page; must stay empty. */
  problems: string[];
  /** Opens an additional isolated browser context (another person or device). */
  openContext: () => Promise<BrowserContext>;
  mailbox: Mailbox;
  /** A unique address for the given label. */
  address: (label: string) => string;
}

const runId = Date.now().toString(36);
let counter = 0;

export const test = base.extend<Fixtures>({
  // Every test starts with fresh rate-limit counters (see throttle.ts); the limiter stays active.
  problems: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      resetRateLimits();
      const problems: string[] = [];
      await use(problems);
      expect(problems, 'console errors, CSP violations or server errors').toEqual([]);
    },
    { auto: true },
  ],
  context: async ({ context, problems }, use) => {
    watch(context, problems);
    await use(context);
  },
  openContext: async ({ browser, problems }, use) => {
    const opened: BrowserContext[] = [];
    await use(async () => {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: BASE_URL });
      watch(context, problems);
      opened.push(context);
      return context;
    });
    // Traces of these contexts are recorded by the configured trace mode.
    for (const context of opened) {
      await context.close();
    }
  },
  // eslint-disable-next-line no-empty-pattern
  mailbox: async ({}, use) => {
    await use(new Mailbox());
  },
  // eslint-disable-next-line no-empty-pattern
  address: async ({}, use) => {
    counter += 1;
    const sequence = String(counter);
    await use(
      (label: string) =>
        `${label}-${runId}-${sequence}-${Math.random().toString(36).slice(2, 6)}@example.com`,
    );
  },
});

export { expect };
