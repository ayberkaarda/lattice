import { AUTH_PATHS, safeReturnUrl } from './auth-routes';

describe('safeReturnUrl', () => {
  it('keeps paths inside the app', () => {
    expect(safeReturnUrl('/workspaces/team?tab=members#top')).toBe(
      '/workspaces/team?tab=members#top',
    );
    expect(safeReturnUrl('/')).toBe('/');
  });

  it.each([
    undefined,
    null,
    42,
    '',
    'workspaces',
    'https://evil.example/',
    '//evil.example/path',
    '/\\evil.example',
    '/\tjavascript:alert(1)',
    'javascript:alert(1)',
  ])('falls back to the home page for %s', (value) => {
    expect(safeReturnUrl(value)).toBe(AUTH_PATHS.home);
  });
});
