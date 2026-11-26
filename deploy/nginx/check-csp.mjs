// Loads the app through the edge in headless Chromium and fails on any
// Content Security Policy violation or console error.
//
// Usage (Playwright must be installed in frontend/):
//   node deploy/nginx/check-csp.mjs https://localhost:58443 [/route ...]
//
// The certificate is not verified: the test stack uses a self-signed one.

import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const base = process.argv[2];
if (!base) {
  console.error('usage: node check-csp.mjs <edge origin>');
  process.exit(2);
}

const require = createRequire(resolve('frontend', 'package.json'));
const { chromium } = require('@playwright/test');

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ ignoreHTTPSErrors: true });
const page = await context.newPage();

const problems = [];
page.on('console', (message) => {
  // HTTP error statuses of requests (for example the 401 of a logged-out session
  // probe) are application behaviour, not policy problems.
  if (/^Failed to load resource/.test(message.text())) return;
  if (message.type() === 'error' || /content security policy/i.test(message.text())) {
    problems.push(`console ${message.type()}: ${message.text()}`);
  }
});
page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
await page.addInitScript(() => {
  document.addEventListener('securitypolicyviolation', (event) => {
    console.error(
      `CSP violation: ${event.violatedDirective} blocked ${event.blockedURI || 'inline'} ${event.sample ?? ''}`,
    );
  });
});

await page.goto(base, { waitUntil: 'networkidle' });
const rendered = await page.evaluate(() => (document.querySelector('app-root')?.textContent ?? '').trim().length);
// Further client-side routes can be passed as extra arguments, e.g. /auth/login.
const routes = {};
for (const route of process.argv.slice(3)) {
  await page.goto(`${base}${route}`, { waitUntil: 'networkidle' });
  routes[route] = await page.evaluate(
    () => (document.querySelector('app-root')?.textContent ?? '').trim().length,
  );
}
const styles = await page.evaluate(() =>
  [...document.querySelectorAll('style')].map((element) => element.nonce || element.getAttribute('nonce') || ''),
);
await browser.close();

if (rendered === 0) problems.push('app-root is empty on /');
for (const [route, length] of Object.entries(routes)) {
  if (length === 0) problems.push(`app-root is empty on ${route}`);
}
console.log(`rendered text length on /: ${rendered}; routes: ${JSON.stringify(routes)}`);
console.log(`<style> nonces: ${JSON.stringify(styles)}`);

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log('no CSP violations or console errors');
