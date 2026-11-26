import { expect, test } from '@playwright/test';

test('loads the runtime config and renders the application shell', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', (message) => {
    // The browser logs the expected 401 of the signed-out session probe as a failed resource.
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) {
      consoleErrors.push(message.text());
    }
  });
  // The shell restores the session on start; answer that probe as a signed-out visitor.
  await page.route('**/api/v1/auth/refresh/', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/problem+json',
      body: JSON.stringify({
        type: 'about:blank',
        title: 'Not authenticated',
        status: 401,
        detail: 'No session.',
        reason: 'AUTHENTICATION_FAILED',
      }),
    }),
  );
  const configResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith('/config.json'),
  );

  await page.goto('/');

  const response = await configResponse;
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual({ API_URL: '/api/v1', WS_URL: '/ws' });

  await expect(page).toHaveTitle('Lattice');
  await expect(page.getByRole('banner').getByRole('link', { name: 'Lattice' })).toBeVisible();
  await expect(page.getByRole('main')).toBeAttached();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(consoleErrors).toEqual([]);
});

test('shows a startup error instead of the shell when the config is unavailable', async ({
  page,
}) => {
  await page.route('**/config.json', (route) => route.fulfill({ status: 503, body: '' }));

  await page.goto('/');

  await expect(page.getByRole('alert')).toHaveText(
    'Lattice could not start. Please reload the page.',
  );
  await expect(page.getByRole('banner')).toHaveCount(0);
});
