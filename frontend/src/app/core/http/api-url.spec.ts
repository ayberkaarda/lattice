import { TestBed } from '@angular/core/testing';

import { provideAppConfig } from '../config/app-config';
import { ApiUrl } from './api-url';

function setup(apiUrl = '/api/v1'): ApiUrl {
  TestBed.configureTestingModule({ providers: [provideAppConfig({ apiUrl, wsUrl: '/ws' })] });
  return TestBed.inject(ApiUrl);
}

describe('ApiUrl', () => {
  it('builds endpoint URLs under the configured base path', () => {
    const url = setup('/api/v1/');

    expect(url.to('/auth/login/')).toBe('/api/v1/auth/login/');
    expect(url.to('/workspaces/{slug}/members/{user_id}/', { slug: 'team', user_id: 'u-1' })).toBe(
      '/api/v1/workspaces/team/members/u-1/',
    );
  });

  it('percent-encodes path parameters so they cannot add segments or a query', () => {
    const url = setup();

    expect(url.to('/workspaces/{slug}/', { slug: '../admin?x=1' })).toBe(
      '/api/v1/workspaces/..%2Fadmin%3Fx%3D1/',
    );
  });

  it('rejects an empty path parameter', () => {
    const url = setup();

    expect(() => url.to('/workspaces/{slug}/', { slug: '' })).toThrow(/slug/);
  });

  it('recognizes only same-origin URLs under the API path', () => {
    const url = setup();
    const origin = url.origin;

    expect(url.isApiRequest('/api/v1/workspaces/')).toBe(true);
    expect(url.isApiRequest('/api/v1')).toBe(true);
    expect(url.isApiRequest(`${origin}/api/v1/auth/me/`)).toBe(true);
    expect(url.isApiRequest('/api/v10/workspaces/')).toBe(false);
    expect(url.isApiRequest('/config.json')).toBe(false);
    expect(url.isApiRequest('/api/v1/../admin/')).toBe(false);
    expect(url.isApiRequest('https://evil.example/api/v1/workspaces/')).toBe(false);
    expect(url.isApiRequest('//evil.example/api/v1/workspaces/')).toBe(false);
    expect(url.isApiRequest(`${origin}.evil.example/api/v1/`)).toBe(false);
    expect(url.isApiRequest('http://[invalid/api/v1/')).toBe(false);
  });

  it('supports an absolute API base URL', () => {
    const url = setup('https://api.lattice.example/v1');

    expect(url.origin).toBe('https://api.lattice.example');
    expect(url.to('/auth/me/')).toBe('https://api.lattice.example/v1/auth/me/');
    expect(url.isApiRequest('https://api.lattice.example/v1/auth/me/')).toBe(true);
    expect(url.isApiRequest('/v1/auth/me/')).toBe(false);
  });
});
