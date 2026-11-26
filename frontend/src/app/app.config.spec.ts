import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { createAppConfig } from './app.config';
import { routes } from './app.routes';
import { APP_CONFIG } from './core/config/app-config';

describe('createAppConfig', () => {
  it('provides the runtime config and the application routes', () => {
    const runtimeConfig = { apiUrl: '/api/v1', wsUrl: '/ws' };
    TestBed.configureTestingModule({ providers: createAppConfig(runtimeConfig).providers });

    expect(TestBed.inject(APP_CONFIG)).toBe(runtimeConfig);
    expect(TestBed.inject(Router).config).toEqual(routes);
  });
});
