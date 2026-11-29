import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  input,
  output,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import { Tree, TreeItem, TreeItemGroup } from '@angular/aria/tree';

import { Icon } from '../../../shared/ui';
import { MapStore } from '../store/map.store';
import { ViewStateStore } from '../store/view-state.store';
import { type OutlineEntry, outlineEntries } from './outline-model';

/** How the outline is shown: hidden until it holds focus, or always as a panel. */
export type OutlineMode = 'hidden' | 'panel';

/**
 * The map as an accessible tree (spec 5.5): an `@angular/aria` tree with one item per visible
 * node, the user's collapsed branches as `aria-expanded="false"`, roving focus and typeahead.
 * It is the screen-reader path through the map and stays in sync with the canvas both ways:
 * moving through the tree selects the node in `MapStore`, and a selection made on the canvas
 * moves the tree's active item. Opening or closing a branch writes the user's view state.
 *
 * In `hidden` mode it is visually hidden until keyboard focus enters it, then shows as a small
 * floating panel so sighted keyboard users can see where they are.
 */
@Component({
  selector: 'app-map-outline',
  imports: [Icon, NgTemplateOutlet, Tree, TreeItem, TreeItemGroup],
  templateUrl: './map-outline.html',
  styleUrl: './map-outline.css',
  host: {
    '[attr.data-mode]': 'mode()',
    '(keydown)': 'onKeydown($event)',
    '(dblclick)': 'onDoubleClick($event)',
  },
})
export class MapOutline {
  private readonly store = inject(MapStore);
  private readonly viewState = inject(ViewStateStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  readonly mode = input<OutlineMode>('hidden');

  /** Enter or double click on a node: the page shows it (center on the canvas). */
  readonly activate = output<string>();

  private readonly tree = viewChild(Tree);
  private readonly items = viewChildren(TreeItem);

  protected readonly rootId = this.store.rootId;
  protected readonly entries = computed(() =>
    outlineEntries(
      this.store.nodes(),
      this.store.childrenIndex(),
      this.store.rootId(),
      this.viewState.collapsed(),
    ),
  );
  protected readonly selection = computed(() =>
    this.store.selectedIds().filter((id) => this.entries().has(id)),
  );
  protected readonly loading = computed(() => this.store.status() !== 'ready');

  constructor() {
    const onClick = (event: MouseEvent): void => {
      this.onClick(event);
    };
    this.host.addEventListener('click', onClick, { capture: true });
    inject(DestroyRef).onDestroy(() => {
      this.host.removeEventListener('click', onClick, { capture: true });
    });

    // A selection made elsewhere moves the roving tab stop, without stealing focus.
    effect(() => {
      const target = this.selection().at(-1);
      const items = this.items();
      const tree = this.tree();
      if (target === undefined || tree === undefined) {
        return;
      }
      untracked(() => {
        if (this.host.contains(this.host.ownerDocument.activeElement)) {
          return;
        }
        const item = items.find((candidate) => candidate.value() === target);
        if (item !== undefined) {
          tree._pattern.treeBehavior.sync(item._pattern);
        }
      });
    });
  }

  protected entry(id: string): OutlineEntry | undefined {
    return this.entries().get(id);
  }

  protected onSelection(ids: readonly string[]): void {
    const same =
      ids.length === this.selection().length &&
      ids.every((id, index) => id === this.selection()[index]);
    if (!same) {
      this.store.select(ids);
    }
  }

  protected onExpanded(id: string, expanded: boolean): void {
    const entry = this.entries().get(id);
    // Only a real change is written (the input binding echoes the stored state back).
    if (entry?.collapsed === expanded) {
      void this.viewState.setCollapsed(id, !expanded);
    }
  }

  /**
   * Pointer input, handled in the capture phase so aria's toggle-on-click never runs: a click
   * selects the node and the chevron opens or closes its branch. Keyboard input is aria's.
   */
  private onClick(event: MouseEvent): void {
    const id = this.idFrom(event.target);
    if (id === null) {
      return;
    }
    event.stopPropagation();
    const entry = this.entries().get(id);
    const onTwisty = event.target instanceof Element && event.target.closest('.twisty') !== null;
    if (onTwisty && entry !== undefined && entry.children.length > 0) {
      void this.viewState.setCollapsed(id, !entry.collapsed);
      return;
    }
    this.store.select([id]);
    const item = this.items().find((candidate) => candidate.value() === id);
    const tree = this.tree();
    if (item !== undefined && tree !== undefined) {
      tree._pattern.treeBehavior.sync(item._pattern);
    }
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    const id = this.idFrom(event.target);
    if (id !== null) {
      event.preventDefault();
      this.activate.emit(id);
    }
  }

  protected onDoubleClick(event: MouseEvent): void {
    const id = this.idFrom(event.target);
    if (id !== null) {
      this.activate.emit(id);
    }
  }

  private idFrom(target: EventTarget | null): string | null {
    if (!(target instanceof Element)) {
      return null;
    }
    const item = target.closest<HTMLElement>('[role="treeitem"]');
    return item?.dataset['nodeId'] ?? null;
  }
}
