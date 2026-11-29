import { HttpClient, type HttpResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { type Observable, map } from 'rxjs';

import type { ExportKind } from './api-schema';
import { ApiUrl } from './api-url';

/** A downloaded export, ready to save. */
export interface ExportFile {
  /** Name from `Content-Disposition`, or `map.md` / `map.json` when it is missing. */
  readonly filename: string;
  readonly mediaType: string;
  readonly text: string;
  readonly blob: Blob;
}

const MEDIA_TYPES: Readonly<Record<ExportKind, string>> = {
  markdown: 'text/markdown',
  json: 'application/json',
};

const EXTENSIONS: Readonly<Record<ExportKind, string>> = { markdown: 'md', json: 'json' };

/** Removes path separators and control characters so the name is a single file name. */
function cleanName(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[/\\\u0000-\u001f\u007f]/g, '_').trim();
}

/** Reads the file name from a `Content-Disposition` header (`filename*` wins over `filename`). */
export function filenameFromDisposition(header: string | null): string | null {
  if (header === null) {
    return null;
  }
  const extended = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (extended?.[2] !== undefined) {
    try {
      const decoded = cleanName(decodeURIComponent(extended[2].trim()));
      if (decoded !== '') {
        return decoded;
      }
    } catch {
      // Fall back to the plain parameter.
    }
  }
  const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(header);
  const value = plain?.[1]?.replace(/\\(.)/g, '$1') ?? plain?.[2]?.trim();
  if (value === undefined) {
    return null;
  }
  const cleaned = cleanName(value);
  return cleaned === '' ? null : cleaned;
}

/**
 * Typed calls to `/maps/{map_id}/export/`. The body is read as text, so a Problem Details
 * error still maps to a typed `ApiError`; Markdown and JSON always contain the full tree.
 */
@Injectable({ providedIn: 'root' })
export class ExportsApi {
  private readonly http = inject(HttpClient);
  private readonly url = inject(ApiUrl);

  download(mapId: string, kind: ExportKind): Observable<ExportFile> {
    return this.http
      .get(this.url.to('/maps/{map_id}/export/', { map_id: mapId }), {
        params: { kind },
        observe: 'response',
        responseType: 'text',
      })
      .pipe(map((response) => this.toFile(response, kind)));
  }

  private toFile(response: HttpResponse<string>, kind: ExportKind): ExportFile {
    const text = response.body ?? '';
    const mediaType = MEDIA_TYPES[kind];
    const filename =
      filenameFromDisposition(response.headers.get('Content-Disposition')) ??
      `map.${EXTENSIONS[kind]}`;
    return { filename, mediaType, text, blob: new Blob([text], { type: mediaType }) };
  }
}
