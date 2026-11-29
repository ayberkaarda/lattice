import type { DialogRef } from '@angular/cdk/dialog';
import { DOCUMENT } from '@angular/common';
import {
  booleanAttribute,
  Component,
  computed,
  DestroyRef,
  inject,
  input,
  output,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { DialogService } from '../../../shared/ui';
import { MapStore } from '../store/map.store';
import { ViewStateStore } from '../store/view-state.store';
import { PaletteDialog, type PaletteDialogData } from './palette-dialog';
import { paletteEntries } from './palette-search';

/** Ctrl+K on Windows and Linux, Cmd+K on macOS (no Shift or Alt). */
export function isPaletteShortcut(event: KeyboardEvent): boolean {
  return (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === 'k'
  );
}

/**
 * Mount point of the command palette in the editor page. Renders nothing; opens on Ctrl/Cmd+K
 * (while `shortcut` is on) or `open()`. Picking a node opens any folded branch above it,
 * selects it in `MapStore` and emits `jump` so the page can center the canvas on it. Focus
 * returns to where it was before the palette opened.
 *
 * ```html
 * <app-map-palette #palette (jump)="canvas.centerOn($event)" />
 * ```
 */
@Component({
  selector: 'app-map-palette',
  template: '',
  styles: ':host { display: none; }',
})
export class MapPalette {
  private readonly store = inject(MapStore);
  private readonly viewState = inject(ViewStateStore);
  private readonly dialogs = inject(DialogService);
  private ref: DialogRef<string, PaletteDialog> | null = null;

  /** Answer Ctrl/Cmd+K anywhere on the page. */
  readonly shortcut = input(true, { transform: booleanAttribute });

  /** The chosen node id, after it was selected. */
  readonly jump = output<string>();

  private readonly entries = computed(() =>
    paletteEntries(
      this.store.nodes(),
      this.store.childrenIndex(),
      this.store.rootId(),
      this.viewState.collapsed(),
    ),
  );

  constructor() {
    const doc = inject(DOCUMENT);
    const onKeydown = (event: KeyboardEvent): void => {
      if (this.shortcut() && !event.defaultPrevented && isPaletteShortcut(event)) {
        event.preventDefault();
        void this.open();
      }
    };
    doc.addEventListener('keydown', onKeydown);
    inject(DestroyRef).onDestroy(() => {
      doc.removeEventListener('keydown', onKeydown);
      this.ref?.close();
    });
  }

  /** True while the palette is open. */
  get isOpen(): boolean {
    return this.ref !== null;
  }

  /** Opens the palette (no-op while open); resolves to the chosen node id, if any. */
  async open(): Promise<string | undefined> {
    if (this.ref !== null) {
      return undefined;
    }
    const ref = this.dialogs.open<string, PaletteDialogData, PaletteDialog>(PaletteDialog, {
      data: { entries: this.entries },
      size: 'md',
    });
    this.ref = ref;
    const id = await firstValueFrom(ref.closed);
    this.ref = null;
    if (id === undefined || !this.store.nodes().has(id)) {
      return undefined;
    }
    const entry = this.entries().find((candidate) => candidate.id === id);
    for (const ancestor of entry?.foldedAncestors ?? []) {
      void this.viewState.setCollapsed(ancestor, false);
    }
    this.store.select([id]);
    this.jump.emit(id);
    return id;
  }
}
