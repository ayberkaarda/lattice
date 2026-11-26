import { screen } from '@testing-library/angular';

import { TEST_USER } from '../../../core/testing/auth-fixtures';
import { setupPage } from '../testing/auth-testing';
import { NotFoundPage } from './not-found-page';

describe('NotFoundPage', () => {
  it('sends a signed-out visitor to sign in', async () => {
    const page = await setupPage([{ path: 'missing', component: NotFoundPage }]);
    await page.open('/missing');

    expect(screen.getByRole('heading', { level: 1, name: 'Page not found' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to sign in' }).getAttribute('href')).toBe(
      '/auth/login',
    );
  });

  it('sends a signed-in user to the workspaces', async () => {
    const page = await setupPage([{ path: 'missing', component: NotFoundPage }], {
      user: TEST_USER,
    });
    await page.open('/missing');

    expect(screen.getByRole('link', { name: 'Go to your workspaces' }).getAttribute('href')).toBe(
      '/workspaces',
    );
  });
});
