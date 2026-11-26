import { DOCUMENT, Injectable, inject } from '@angular/core';

import { APP_CONFIG } from '../config/app-config';
import type { ApiPath, PathArgs } from './api-schema';

/**
 * Resolves API paths against the configured `API_URL` and decides which request URLs belong to
 * the API. Only those may carry the bearer token.
 */
@Injectable({ providedIn: 'root' })
export class ApiUrl {
  private readonly documentBase = inject(DOCUMENT).baseURI;
  private readonly base = new URL(inject(APP_CONFIG).apiUrl, this.documentBase);
  private readonly basePath = this.base.pathname.replace(/\/+$/, '');
  /** Same-origin APIs get root-relative URLs; another origin gets absolute ones. */
  private readonly prefix =
    this.base.origin === new URL(this.documentBase).origin
      ? this.basePath
      : `${this.base.origin}${this.basePath}`;

  /** Origin the API is served from, e.g. `https://lattice.example`. */
  get origin(): string {
    return this.base.origin;
  }

  /**
   * Builds the request URL of an endpoint. Path parameters are percent-encoded, so a value can
   * never add path segments or a query.
   */
  to<P extends ApiPath>(path: P, ...args: PathArgs<P>): string {
    const params: Readonly<Record<string, string>> = args[0] ?? {};
    const filled = path.replace(/\{([^}]+)\}/g, (_match, name: string) => {
      const value = params[name];
      if (value === undefined || value === '') {
        throw new Error(`Missing path parameter "${name}" for ${path}.`);
      }
      return encodeURIComponent(value);
    });
    return `${this.prefix}${filled}`;
  }

  /**
   * True when `url` points at the configured API: the same origin and a path under the API base
   * path. Relative URLs are resolved against the document base, as the browser would.
   */
  isApiRequest(url: string): boolean {
    let target: URL;
    try {
      target = new URL(url, this.documentBase);
    } catch {
      return false;
    }
    if (target.origin !== this.base.origin) {
      return false;
    }
    return target.pathname === this.basePath || target.pathname.startsWith(`${this.basePath}/`);
  }
}
