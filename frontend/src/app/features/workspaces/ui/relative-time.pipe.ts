import { LOCALE_ID, Pipe, type PipeTransform, inject } from '@angular/core';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

/**
 * "in 6 days", "2 hours ago", "yesterday": an ISO timestamp relative to `now`, in the app's
 * locale. Pass `now` explicitly where a stable value matters (tests, a list rendered at once).
 */
@Pipe({ name: 'relativeTime' })
export class RelativeTimePipe implements PipeTransform {
  private readonly format = new Intl.RelativeTimeFormat(inject(LOCALE_ID), { numeric: 'auto' });

  transform(value: string, now: number = Date.now()): string {
    const delta = Date.parse(value) - now;
    const size = Math.abs(delta);
    if (size >= DAY) {
      return this.format.format(Math.round(delta / DAY), 'day');
    }
    if (size >= HOUR) {
      return this.format.format(Math.round(delta / HOUR), 'hour');
    }
    return this.format.format(Math.round(delta / MINUTE), 'minute');
  }
}
