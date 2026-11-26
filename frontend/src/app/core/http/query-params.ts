import { HttpParams } from '@angular/common/http';

/** Converts a typed query object to `HttpParams`, skipping keys whose value is undefined. */
export function toHttpParams(
  query: Readonly<Record<string, string | number | boolean | undefined>> = {},
): HttpParams {
  let params = new HttpParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) {
      params = params.set(key, String(value));
    }
  }
  return params;
}
