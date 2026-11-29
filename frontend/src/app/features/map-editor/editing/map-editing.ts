import { computed, DestroyRef, inject, Injectable, signal } from '@angular/core';

import { DialogService, ToastService } from '../../../shared/ui';
import type { Point } from '../canvas/viewport';
import type { Rect } from '../layout/layout-tree';
import { MapStore } from '../store/map.store';
import type { SubmitResult } from '../store/ops-queue';
import { ViewStateStore } from '../store/view-state.store';
import {
  deletionRoots,
  type DropPlan,
  navigate,
  type NavDirection,
  planDrop,
  subtreeOf,
} from './tree-ops';

/** Subtrees larger than this ask for confirmation before they are deleted (spec 5.5). */
export const CONFIRM_DELETE_ABOVE = 5;
/** Screen pixels a pressed node must travel before it is dragged. */
export const DRAG_THRESHOLD = 5;
const HINT_MS = 3500;

export interface EditorHint {
  readonly text: string;
  readonly tone: 'info' | 'warning';
}

export interface DragState {
  readonly nodeId: string;
  readonly startX: number;
  readonly startY: number;
  readonly active: boolean;
  /** Pointer in world coordinates while dragging. */
  readonly world: Point | null;
  readonly plan: DropPlan | null;
}

const HINTS = {
  viewOnly: $localize`:@@mapEditor.hint.viewOnly:This map is view only.`,
  rootDelete: $localize`:@@mapEditor.hint.rootDelete:The central node cannot be deleted.`,
  rootMove: $localize`:@@mapEditor.hint.rootMove:The central node stays where it is.`,
  ownBranch: $localize`:@@mapEditor.hint.ownBranch:A node cannot move into its own branch.`,
  linkPick: $localize`:@@mapEditor.hint.linkPick:Link mode: click the node to link to. Esc cancels.`,
  linkSelf: $localize`:@@mapEditor.hint.linkSelf:Pick a different node to link to.`,
  linkExists: $localize`:@@mapEditor.hint.linkExists:These nodes are already linked.`,
  linkMade: $localize`:@@mapEditor.hint.linkMade:Link added.`,
  nothingToUndo: $localize`:@@mapEditor.hint.nothingToUndo:Nothing to undo.`,
  nothingToRedo: $localize`:@@mapEditor.hint.nothingToRedo:Nothing to redo.`,
  notApplied: $localize`:@@mapEditor.hint.notApplied:That change no longer fits the map and was not made.`,
} as const;

/**
 * The editing behaviour of the map page (spec 5.5), kept out of the template: creating,
 * editing, deleting and moving nodes, keyboard navigation, link mode, undo and redo. It talks
 * only to the stores; the page maps keys and pointer events onto these methods and keeps the
 * canvas in view.
 */
@Injectable()
export class MapEditing {
  private readonly store = inject(MapStore);
  private readonly viewState = inject(ViewStateStore);
  private readonly dialogs = inject(DialogService);
  private readonly toasts = inject(ToastService);
  private hintTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly hintSignal = signal<EditorHint | null>(null);
  private readonly linkSourceSignal = signal<string | null>(null);
  private readonly dragSignal = signal<DragState | null>(null);

  /** A short message over the canvas (link mode, refused drops, nothing to undo). */
  readonly hint = this.hintSignal.asReadonly();
  /** The node a cross-link starts from while link mode is on. */
  readonly linkSource = this.linkSourceSignal.asReadonly();
  readonly drag = this.dragSignal.asReadonly();

  /**
   * Whether this user may change the map now: an editor or owner whose connection was not stopped
   * for good (4403 access removed, 4410 archived, 4401 session ended). Drafts already queued are
   * kept; new changes are refused.
   */
  readonly canEdit = computed(
    () => this.store.canEdit() && this.store.connectionState() !== 'closed',
  );

  /** The node keyboard actions apply to: the most recently selected one that still exists. */
  readonly current = computed(() => this.store.selectedIds().at(-1) ?? null);

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.clearHintTimer();
    });
  }

  /** Shows a hint; it disappears after a few seconds unless `sticky`. */
  showHint(text: string, tone: EditorHint['tone'] = 'info', sticky = false): void {
    this.clearHintTimer();
    this.hintSignal.set({ text, tone });
    if (!sticky) {
      this.hintTimer = setTimeout(() => {
        this.hintTimer = null;
        this.hintSignal.set(null);
      }, HINT_MS);
    }
  }

  clearHint(): void {
    this.clearHintTimer();
    this.hintSignal.set(null);
  }

  /** Adds an empty child to the current node and starts editing it; returns its id. */
  createChild(): string | null {
    const parentId = this.current();
    if (parentId === null || !this.writable()) {
      return null;
    }
    if (this.viewState.isCollapsed(parentId)) {
      void this.viewState.setCollapsed(parentId, false);
    }
    const siblings = this.store.childrenOf(parentId);
    return this.created(this.store.createNode(parentId, siblings.at(-1) ?? null));
  }

  /** Adds an empty sibling after the current node (a child of the root) and edits it. */
  createSibling(): string | null {
    const id = this.current();
    const node = id === null ? undefined : this.store.nodes().get(id);
    if (id === null || node === undefined || !this.writable()) {
      return null;
    }
    if (node.parentId === null) {
      return this.createChild();
    }
    return this.created(this.store.createNode(node.parentId, id));
  }

  /** Starts editing `nodeId` (or the current node). */
  beginEdit(nodeId: string | null = this.current()): boolean {
    if (nodeId === null || !this.writable()) {
      return false;
    }
    if (this.store.selectedIds().at(-1) !== nodeId) {
      this.store.select([nodeId]);
    }
    this.store.startEditing(nodeId);
    return this.store.editingNodeId() === nodeId;
  }

  /** Saves edited text once, as one `node.update_text`, and ends editing. */
  commitText(nodeId: string, text: string): void {
    this.store.stopEditing();
    const node = this.store.nodes().get(nodeId);
    if (node === undefined || node.text === text) {
      return;
    }
    this.report(this.store.updateText(nodeId, text));
  }

  /** Ends editing without sending anything. */
  cancelEdit(): void {
    this.store.stopEditing();
  }

  /** Moves the selection to the parent, first child or a sibling; returns the new node. */
  navigate(direction: NavDirection): string | null {
    const target = navigate(this.store.visibleTree(), this.current(), direction);
    if (target !== null) {
      this.store.select([target]);
    }
    return target;
  }

  /** Folds or unfolds the current node for this user only (view state, never an operation). */
  toggleCollapse(nodeId: string | null = this.current()): void {
    if (nodeId === null || this.store.childrenOf(nodeId).length === 0) {
      return;
    }
    void this.viewState.toggle(nodeId).then((error) => {
      if (error !== null) {
        this.toasts.show({
          tone: 'error',
          message: $localize`:@@mapEditor.toast.collapse:That branch could not be folded or unfolded. Try again.`,
        });
      }
    });
  }

  /**
   * Deletes the selected branches (not the root). Asks first when more than five nodes would go.
   * Resolves to the number of nodes removed.
   */
  async deleteSelection(): Promise<number> {
    if (!this.writable()) {
      return 0;
    }
    const nodes = this.store.nodes();
    const selected = this.store.selectedIds();
    const roots = deletionRoots(selected, nodes);
    if (roots.length === 0) {
      if (selected.some((id) => nodes.get(id)?.parentId === null)) {
        this.showHint(HINTS.rootDelete, 'warning');
      }
      return 0;
    }
    const childrenOf = (id: string): readonly string[] => this.store.childrenOf(id);
    const count = roots.reduce((sum, id) => sum + subtreeOf(id, childrenOf).size, 0);
    if (count > CONFIRM_DELETE_ABOVE) {
      const confirmed = await this.dialogs.confirm({
        title: $localize`:@@mapEditor.delete.title:Delete ${count}:count: nodes?`,
        message: $localize`:@@mapEditor.delete.message:The selected branch and everything under it will be removed for everyone. You can undo this afterwards.`,
        confirmLabel: $localize`:@@mapEditor.delete.confirm:Delete`,
        tone: 'danger',
      });
      if (!confirmed) {
        return 0;
      }
    }
    const next = nodes.get(roots[0] ?? '')?.parentId ?? null;
    let removed = 0;
    for (const id of roots) {
      if (this.report(this.store.deleteNode(id))) {
        removed += subtreeOf(id, childrenOf).size;
      }
    }
    if (next !== null && this.store.nodes().has(next)) {
      this.store.select([next]);
    }
    return removed;
  }

  /** Starts link mode from the current node. */
  startLink(): boolean {
    const source = this.current();
    if (source === null || !this.writable()) {
      return false;
    }
    this.linkSourceSignal.set(source);
    this.showHint(HINTS.linkPick, 'info', true);
    return true;
  }

  /** Creates the link from the link-mode source to `targetId` and leaves link mode. */
  completeLink(targetId: string): boolean {
    const source = this.linkSourceSignal();
    if (source === null) {
      return false;
    }
    if (source === targetId) {
      this.showHint(HINTS.linkSelf, 'warning', true);
      return false;
    }
    this.linkSourceSignal.set(null);
    const { result } = this.store.createLink(source, targetId);
    if (!result.ok && result.reason === 'LINK_EXISTS') {
      this.showHint(HINTS.linkExists, 'warning');
      return false;
    }
    if (this.report(result)) {
      this.showHint(HINTS.linkMade);
      return true;
    }
    return false;
  }

  cancelLink(): void {
    if (this.linkSourceSignal() !== null) {
      this.linkSourceSignal.set(null);
      this.clearHint();
    }
  }

  /** Escape: leaves link mode or a drag first; otherwise clears the selection. */
  escape(): void {
    if (this.linkSourceSignal() !== null) {
      this.cancelLink();
      return;
    }
    if (this.dragSignal() !== null) {
      this.dragSignal.set(null);
      return;
    }
    this.store.clearSelection();
  }

  async undo(): Promise<void> {
    await this.undoOrRedo('undo');
  }

  async redo(): Promise<void> {
    await this.undoOrRedo('redo');
  }

  /** A primary press on a node: a drag may follow once the pointer moves far enough. */
  pressNode(nodeId: string, clientX: number, clientY: number): boolean {
    if (!this.canEdit() || this.linkSourceSignal() !== null) {
      return false;
    }
    this.dragSignal.set({
      nodeId,
      startX: clientX,
      startY: clientY,
      active: false,
      world: null,
      plan: null,
    });
    return true;
  }

  /** Pointer moved during a press; starts or updates the drag and its drop plan. */
  movePointer(
    clientX: number,
    clientY: number,
    world: Point,
    rects: ReadonlyMap<string, Rect>,
  ): void {
    const drag = this.dragSignal();
    if (drag === null) {
      return;
    }
    if (!drag.active) {
      if (Math.hypot(clientX - drag.startX, clientY - drag.startY) < DRAG_THRESHOLD) {
        return;
      }
      if (this.store.nodes().get(drag.nodeId)?.parentId === null) {
        this.dragSignal.set(null);
        this.showHint(HINTS.rootMove, 'warning');
        return;
      }
    }
    const plan = planDrop(drag.nodeId, world.x, world.y, rects, this.store.nodes(), (id) =>
      this.store.childrenOf(id),
    );
    this.dragSignal.set({ ...drag, active: true, world, plan });
    if (plan !== null && !plan.valid) {
      this.showHint(HINTS.ownBranch, 'warning', true);
    } else if (this.hintSignal()?.text === HINTS.ownBranch) {
      this.clearHint();
    }
  }

  /**
   * The press ended. Returns true when it was a drag (so the click that follows is ignored); a
   * valid drop sends one `node.move` with an `after_id` anchor, an invalid one only explains why.
   */
  releasePointer(): boolean {
    const drag = this.dragSignal();
    this.dragSignal.set(null);
    if (!drag?.active) {
      return false;
    }
    const plan = drag.plan;
    if (plan === null) {
      return true;
    }
    if (!plan.valid) {
      this.showHint(HINTS.ownBranch, 'warning');
      return true;
    }
    if (this.hintSignal()?.text === HINTS.ownBranch) {
      this.clearHint();
    }
    if (plan.move !== null) {
      this.report(this.store.moveNode(drag.nodeId, plan.move.parentId, plan.move.afterId));
      this.store.select([drag.nodeId]);
    }
    return true;
  }

  private created(created: { nodeId: string; result: SubmitResult }): string | null {
    if (!this.report(created.result)) {
      return null;
    }
    this.store.select([created.nodeId]);
    this.store.startEditing(created.nodeId);
    return created.nodeId;
  }

  /** True when changes are allowed; otherwise explains why not. */
  writable(): boolean {
    if (this.canEdit()) {
      return true;
    }
    this.showHint(HINTS.viewOnly, 'warning');
    return false;
  }

  /** True for an accepted submission; explains a refused one. */
  private report(result: SubmitResult): boolean {
    if (result.ok) {
      return true;
    }
    if (result.reason === 'READ_ONLY') {
      this.showHint(HINTS.viewOnly, 'warning');
    } else if (result.reason !== 'NOT_READY') {
      this.showHint(HINTS.notApplied, 'warning');
    }
    return false;
  }

  private async undoOrRedo(action: 'undo' | 'redo'): Promise<void> {
    if (!this.writable()) {
      return;
    }
    const outcome = action === 'undo' ? await this.store.undo() : await this.store.redo();
    if (outcome.ok) {
      return;
    }
    switch (outcome.reason) {
      case 'NOTHING_TO_UNDO':
        this.showHint(action === 'undo' ? HINTS.nothingToUndo : HINTS.nothingToRedo);
        return;
      case 'NOT_READY':
        return;
      case 'UNDO_CONFLICT':
        this.toasts.show({
          tone: 'error',
          message: $localize`:@@mapEditor.toast.undoConflict:That change can no longer be undone, because the map changed since.`,
        });
        return;
      default:
        this.toasts.show({
          tone: 'error',
          message: $localize`:@@mapEditor.toast.undoFailed:Undo or redo did not go through. Try again.`,
        });
    }
  }

  private clearHintTimer(): void {
    if (this.hintTimer !== null) {
      clearTimeout(this.hintTimer);
      this.hintTimer = null;
    }
  }
}
