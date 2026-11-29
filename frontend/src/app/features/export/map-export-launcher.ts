import { DOCUMENT } from '@angular/common';
import {
  afterNextRender,
  booleanAttribute,
  Component,
  DestroyRef,
  inject,
  input,
  output,
} from '@angular/core';
import type { DialogRef } from '@angular/cdk/dialog';
import { firstValueFrom } from 'rxjs';

import { DialogService } from '../../shared/ui';
import { ExportDialog, type ExportDialogData } from './export-dialog';
import { type ExportFormat, MapExporter, type PngSourceProvider } from './map-exporter';

/** Ctrl+E on Windows and Linux, Cmd+E on macOS (no Shift or Alt). */
export function isExportShortcut(event: KeyboardEvent): boolean {
  return (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === 'e'
  );
}

/**
 * Mount point of the export dialog in the editor page. Renders nothing; call `open()` from a
 * toolbar button, or let it answer Ctrl/Cmd+E (spec 5.5) while `shortcut` is on. Focus returns
 * to the element that was focused before the dialog opened.
 *
 * ```html
 * <app-map-export #exporter [mapId]="id" [mapTitle]="title" [pngSource]="pngSource" />
 * <button appButton (click)="exporter.open()">Export</button>
 * ```
 */
@Component({
  selector: 'app-map-export',
  template: '',
  styles: ':host { display: none; }',
})
export class MapExportLauncher {
  private readonly dialogs = inject(DialogService);
  private readonly exporter = inject(MapExporter);
  private ref: DialogRef<ExportFormat, ExportDialog> | null = null;

  readonly mapId = input.required<string>();
  readonly mapTitle = input.required<string>();
  /** Returns the SVG to draw for PNG exports (see `PngSource`). */
  readonly pngSource = input.required<PngSourceProvider>();
  /** Answer Ctrl/Cmd+E anywhere on the page. */
  readonly shortcut = input(true, { transform: booleanAttribute });

  /** Emits the format after a successful download. */
  readonly exported = output<ExportFormat>();

  constructor() {
    const doc = inject(DOCUMENT);
    const onKeydown = (event: KeyboardEvent): void => {
      if (this.shortcut() && !event.defaultPrevented && isExportShortcut(event)) {
        event.preventDefault();
        void this.open();
      }
    };
    doc.addEventListener('keydown', onKeydown);
    inject(DestroyRef).onDestroy(() => {
      doc.removeEventListener('keydown', onKeydown);
      this.ref?.close();
    });
    // Read font files while online, so a later PNG export works without a connection.
    afterNextRender(() => {
      this.exporter.warmUp();
    });
  }

  /** True while the dialog is open. */
  get isOpen(): boolean {
    return this.ref !== null;
  }

  /** Opens the dialog (no-op while it is open); resolves when it closes. */
  async open(format?: ExportFormat): Promise<ExportFormat | undefined> {
    if (this.ref !== null) {
      return undefined;
    }
    const data: ExportDialogData = {
      mapId: this.mapId(),
      mapTitle: this.mapTitle(),
      pngSource: this.pngSource(),
      ...(format === undefined ? {} : { format }),
    };
    const ref = this.dialogs.open<ExportFormat, ExportDialogData, ExportDialog>(ExportDialog, {
      data,
      size: 'md',
    });
    this.ref = ref;
    const result = await firstValueFrom(ref.closed);
    this.ref = null;
    if (result !== undefined) {
      this.exported.emit(result);
    }
    return result;
  }
}
