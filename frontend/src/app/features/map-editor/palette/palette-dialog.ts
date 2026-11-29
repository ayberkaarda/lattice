import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { Combobox, ComboboxPopup, ComboboxWidget } from '@angular/aria/combobox';
import { Listbox, Option } from '@angular/aria/listbox';
import {
  afterRenderEffect,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  signal,
  type Signal,
  untracked,
  viewChild,
} from '@angular/core';

import { DIALOG_CONTEXT } from '../../../shared/ui';
import { type PaletteEntry, type PaletteResult, searchNodes } from './palette-search';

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

  /** The result list the active option was last placed on. */
  private shown: readonly PaletteResult[] | null = null;
  /** Arrow presses (+1 down, -1 up) made while a newer result list was not yet shown. */
  private moves = 0;
  /** Whether Enter was pressed while a newer result list was not yet shown. */
  private enter = false;

  constructor() {
    // Keys pressed between typing and the next render would act on the old option list (and
    // the old order), so they are held here, in the capture phase before the combobox sees
    // them, and replayed once the listbox shows the new results.
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const onKeydown = (event: KeyboardEvent): void => {
      this.holdKey(event);
    };
    host.addEventListener('keydown', onKeydown, { capture: true });
    inject(DestroyRef).onDestroy(() => {
      host.removeEventListener('keydown', onKeydown, { capture: true });
    });

    // A new result list starts on its best match, so Enter jumps at once.
    afterRenderEffect(() => {
      const results = this.results();
      const listbox = this.listbox();
      // The listbox learns its option order from a DOM observer, which can lag one render.
      const rendered = listbox?._collection.orderedItems() ?? [];
      // Untracked: moving the active option must not re-run this effect.
      untracked(() => {
        if (listbox === undefined || results === this.shown || !sameOrder(rendered, results)) {
          return;
        }
        this.shown = results;
        const { moves, enter } = this;
        this.moves = 0;
        this.enter = false;
        const count = results.length;
        if (count === 0) {
          return;
        }
        // Counted from the best match and wrapping at both ends, as single presses do.
        const index = ((moves % count) + count) % count;
        listbox.gotoIndex(index);
        const chosen = results[index];
        if (enter && chosen !== undefined) {
          this.ref.close(chosen.entry.id);
        }
      });
    });
  }

  private holdKey(event: KeyboardEvent): void {
    if (
      !(event.target instanceof HTMLInputElement) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      this.results() === this.shown
    ) {
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      this.moves += event.key === 'ArrowDown' ? 1 : -1;
    } else if (event.key === 'Enter') {
      this.enter = true;
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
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

/** Whether the listbox's options are the results, in the same order. */
function sameOrder(
  options: readonly Pick<Option<unknown>, 'value'>[],
  results: readonly PaletteResult[],
): boolean {
  return (
    options.length === results.length &&
    options.every((option, index) => option.value() === results[index]?.entry.id)
  );
}
