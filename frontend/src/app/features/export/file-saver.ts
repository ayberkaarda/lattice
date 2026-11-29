import { DOCUMENT } from '@angular/common';
import { inject, Injectable } from '@angular/core';

/** How long an object URL stays valid after the download started. */
const REVOKE_DELAY_MS = 30_000;
const MAX_NAME_LENGTH = 120;

/**
 * A safe file name from a map title: path separators, control and reserved characters are
 * replaced, whitespace collapses, and an empty title becomes "map".
 */
export function fileNameFor(title: string, extension: string): string {
  const cleaned = title
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, MAX_NAME_LENGTH)
    .trim();
  return `${cleaned === '' ? 'map' : cleaned}.${extension}`;
}

/** Starts a browser download of a blob (an anchor with an object URL). */
@Injectable({ providedIn: 'root' })
export class FileSaver {
  private readonly document = inject(DOCUMENT);

  save(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const anchor = this.document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    this.document.body.appendChild(anchor);
    try {
      anchor.click();
    } finally {
      anchor.remove();
      // Revoking at once can cancel the download in some browsers.
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, REVOKE_DELAY_MS);
    }
  }
}
