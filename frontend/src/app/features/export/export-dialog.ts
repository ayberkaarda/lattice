import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { DOCUMENT } from '@angular/common';
import { Component, computed, DestroyRef, inject, signal } from '@angular/core';

import { ApiError, apiErrorMessage } from '../../core/http/api-error';
import { Button, DialogActions, DialogFrame, Icon, ToastService } from '../../shared/ui';
import {
  type ExportFormat,
  MapExporter,
  NothingToExportError,
  type PngSourceProvider,
} from './map-exporter';

export interface ExportDialogData {
  readonly mapId: string;
  readonly mapTitle: string;
  readonly pngSource: PngSourceProvider;
  /** Format chosen when the dialog opens. Defaults to PNG. */
  readonly format?: ExportFormat;
}

interface FormatOption {
  readonly format: ExportFormat;
  readonly title: string;
  readonly extension: string;
  readonly hint: string;
  readonly scope: string;
  /** Markdown and JSON are built by the server. */
  readonly needsNetwork: boolean;
}

const OPTIONS: readonly FormatOption[] = [
  {
    format: 'png',
    title: $localize`:@@export.dialog.png.title:Image`,
    extension: '.png',
    hint: $localize`:@@export.dialog.png.hint:The map as you see it, with your collapsed branches folded. Works offline.`,
    scope: $localize`:@@export.dialog.png.scope:Your view`,
    needsNetwork: false,
  },
  {
    format: 'markdown',
    title: $localize`:@@export.dialog.markdown.title:Markdown`,
    extension: '.md',
    hint: $localize`:@@export.dialog.markdown.hint:Every node as a nested list, with cross-links, for notes and documents.`,
    scope: $localize`:@@export.dialog.markdown.scope:Full map`,
    needsNetwork: true,
  },
  {
    format: 'json',
    title: $localize`:@@export.dialog.json.title:JSON`,
    extension: '.json',
    hint: $localize`:@@export.dialog.json.hint:The complete map data, for backups and other tools.`,
    scope: $localize`:@@export.dialog.json.scope:Full map`,
    needsNetwork: true,
  },
];

/**
 * Lets the user pick PNG, Markdown or JSON and downloads the file. Opened through
 * `MapExportLauncher` (or `DialogService.open`) with {@link ExportDialogData}; closes with the
 * exported format, or undefined when cancelled.
 */
@Component({
  selector: 'app-export-dialog',
  imports: [Button, DialogActions, DialogFrame, Icon],
  templateUrl: './export-dialog.html',
  styleUrl: './export-dialog.css',
})
export class ExportDialog {
  protected readonly data = inject<ExportDialogData>(DIALOG_DATA);
  protected readonly ref = inject<DialogRef<ExportFormat>>(DialogRef);
  private readonly exporter = inject(MapExporter);
  private readonly toasts = inject(ToastService);
  private readonly window = inject(DOCUMENT).defaultView;

  protected readonly options = OPTIONS;
  protected readonly online = signal(this.window?.navigator.onLine ?? true);
  protected readonly format = signal<ExportFormat>(this.data.format ?? 'png');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  protected readonly chosen = computed(
    () => OPTIONS.find((option) => option.format === this.format()) ?? OPTIONS[0],
  );
  protected readonly blocked = computed(() => this.unavailable(this.chosen()));

  protected readonly title = $localize`:@@export.dialog.title:Export map`;
  protected readonly description = $localize`:@@export.dialog.description:Choose a format. The file downloads to your device.`;

  constructor() {
    const win = this.window;
    if (win !== null) {
      const update = (): void => {
        this.online.set(win.navigator.onLine);
      };
      win.addEventListener('online', update);
      win.addEventListener('offline', update);
      inject(DestroyRef).onDestroy(() => {
        win.removeEventListener('online', update);
        win.removeEventListener('offline', update);
      });
    }
    this.exporter.warmUp();
  }

  protected unavailable(option: FormatOption | undefined): boolean {
    return option?.needsNetwork === true && !this.online();
  }

  protected choose(format: ExportFormat): void {
    this.format.set(format);
    this.error.set(null);
  }

  protected async run(): Promise<void> {
    const option = this.chosen();
    if (this.busy() || option === undefined || this.unavailable(option)) {
      return;
    }
    this.busy.set(true);
    this.error.set(null);
    try {
      const filename =
        option.format === 'png'
          ? await this.exporter.png(this.data.pngSource, this.data.mapTitle)
          : await this.exporter.text(this.data.mapId, option.format);
      this.toasts.show({
        tone: 'success',
        message: $localize`:@@export.dialog.done:Downloaded ${filename}:filename:.`,
      });
      this.ref.close(option.format);
    } catch (error: unknown) {
      this.error.set(this.messageFor(error, option.format));
    } finally {
      this.busy.set(false);
    }
  }

  private messageFor(error: unknown, format: ExportFormat): string {
    if (error instanceof NothingToExportError) {
      return $localize`:@@export.dialog.error.empty:The map is still loading. Try again in a moment.`;
    }
    if (error instanceof ApiError) {
      return apiErrorMessage(error);
    }
    return format === 'png'
      ? $localize`:@@export.dialog.error.png:The image could not be created. Try again, or export Markdown instead.`
      : $localize`:@@export.dialog.error.text:The export failed. Try again.`;
  }
}
