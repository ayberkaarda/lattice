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
  /** Keys held while `results` was not yet shown, in order; at most one Enter, at the end. */
  private held: { results: readonly PaletteResult[]; keys: HeldKey[] } | null = null;

  constructor() {
    // Keys pressed between typing and the next render would act on the old option list (and
    // the old order), so they are held here, in the capture phase before the combobox sees
    // them, and replayed once the listbox shows the results they were pressed for.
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
      // The listbox learns its option order from a DOM observer, which can lag one render, and
      // `gotoIndex` counts in that order. Neither the public API nor the DOM (already in the new
      // order) tells when it has caught up, so the underscored `_collection` is read here; the
      // spec 'reads the option order the listbox navigates by' fails if aria drops it.
      const rendered = listbox?._collection.orderedItems() ?? [];
      // Untracked: moving the active option must not re-run this effect.
      untracked(() => {
        if (listbox === undefined || results === this.shown || !sameOrder(rendered, results)) {
          return;
        }
        this.shown = results;
        // Keys pressed for an older result list that was never shown are dropped.
        const keys = this.held?.results === results ? this.held.keys : [];
        this.held = null;
        const count = results.length;
        if (count === 0) {
          return;
        }
        // From the best match, wrapping at both ends as single presses do.
        let index = 0;
        for (const key of keys) {
          if (key === 'Enter') {
            const chosen = results[index];
            if (chosen !== undefined) {
              this.ref.close(chosen.entry.id);
            }
            return;
          }
          index = (index + (key === 'ArrowDown' ? 1 : count - 1)) % count;
        }
        listbox.gotoIndex(index);
      });
    });
  }

  private holdKey(event: KeyboardEvent): void {
    if (!(event.target instanceof HTMLInputElement)) {
      return;
    }
    // Keys that drive an input method (picking or confirming a candidate) are never navigation.
    // Safari sends the confirming Enter after compositionend, recognisable by keyCode 229.
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only signal for that Enter.
    if (event.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    const results = this.results();
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      results === this.shown ||
      !isHeldKey(event.key)
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (this.held?.results !== results) {
      this.held = { results, keys: [] };
    }
    // Nothing after the first Enter: it closes the palette.
    if (this.held.keys.at(-1) !== 'Enter') {
      this.held.keys.push(event.key);
    }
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

type HeldKey = 'ArrowDown' | 'ArrowUp' | 'Enter';

function isHeldKey(key: string): key is HeldKey {
  return key === 'ArrowDown' || key === 'ArrowUp' || key === 'Enter';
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
