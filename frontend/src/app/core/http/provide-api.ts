import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { type EnvironmentProviders } from '@angular/core';

import { authInterceptor } from './auth.interceptor';
import { problemDetailsInterceptor } from './problem-details.interceptor';

/**
 * HttpClient with the API interceptors. Problem Details mapping runs outermost, so callers
 * always receive an `ApiError`, including after a refresh-and-retry inside `authInterceptor`.
 */
export function provideApi(): EnvironmentProviders {
  return provideHttpClient(withInterceptors([problemDetailsInterceptor, authInterceptor]));
}
