import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { Combobox, ComboboxPopup, ComboboxWidget } from '@angular/aria/combobox';
import { Listbox, Option } from '@angular/aria/listbox';
import {
  afterRenderEffect,
  Component,
  computed,
  inject,
  signal,
  type Signal,
  untracked,
  viewChild,
} from '@angular/core';

import { DIALOG_CONTEXT } from '../../../shared/ui';
import { type PaletteEntry, searchNodes } from './palette-search';

export interface PaletteDialogData {
  /** Searchable nodes, kept current while the palette is open. */
  readonly entries: Signal<readonly PaletteEntry[]>;
}

/**
 * The command palette (spec 5.5): an `@angular/aria` combobox whose popup is a listbox of
 * matching nodes. Arrow keys move through the results while focus stays in the search box,
 * Enter or a click picks one, Escape closes. Closes with the chosen node id.
 */
@Component({
  selector: 'app-palette-dialog',
  imports: [Combobox, ComboboxPopup, ComboboxWidget, Listbox, Option],
  templateUrl: './palette-dialog.html',
  styleUrl: './palette-dialog.css',
})
export class PaletteDialog {
  private readonly data = inject<PaletteDialogData>(DIALOG_DATA);
  private readonly ref = inject<DialogRef<string>>(DialogRef);
  protected readonly titleId =
    inject(DIALOG_CONTEXT, { optional: true })?.titleId ?? 'lt-palette-title';

  private readonly listbox = viewChild(Listbox);

  protected readonly query = signal('');
  protected readonly results = computed(() => searchNodes(this.data.entries(), this.query()));
  protected readonly count = computed(() => this.results().length);
  /** Result count, or why there is none; read out politely as the list changes. */
  protected readonly announcement = computed(() => {
    const count = this.count();
    const query = this.query().trim();
    if (count === 0) {
      return query === ''
        ? $localize`:@@mapEditor.palette.noNodes:This map has no nodes yet.`
        : $localize`:@@mapEditor.palette.noMatch:No node matches “${query}:query:”.`;
    }
    return count === 1
      ? $localize`:@@mapEditor.palette.one:1 node`
      : $localize`:@@mapEditor.palette.many:${count}:count: nodes`;
  });

  constructor() {
    // A new result list starts on its best match, so Enter jumps at once.
    afterRenderEffect(() => {
      this.results();
      const listbox = this.listbox();
      // Untracked: moving the active option must not re-run this effect.
      untracked(() => listbox?.gotoFirst());
    });
  }

  /** The combobox keeps Escape to itself, so the dialog closes from here. */
  protected close(): void {
    this.ref.close();
  }

  protected pick(values: readonly string[]): void {
    const id = values[0];
    if (id !== undefined) {
      this.ref.close(id);
    }
  }
}
