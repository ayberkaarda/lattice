import { DOCUMENT } from '@angular/common';
import { computed, DestroyRef, effect, inject, Injectable, signal, untracked } from '@angular/core';

import { DialogService, type ToastOptions, ToastService } from '../../../shared/ui';
import type { Point } from '../canvas/viewport';
import type { Rect } from '../layout/layout-tree';
import type { NodeVM } from '../model/map-model';
import { MapStore } from '../store/map.store';
import type { QueueEvent, SubmitResult } from '../store/ops-queue';
import { ViewStateStore } from '../store/view-state.store';
import { AuthStore } from '../../../core/auth/auth.store';
import { DraftKeeper, type KeptDraft } from './draft-store';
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
/** Longest node text quoted in hints and toasts. */
const QUOTE_MAX = 60;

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

/**
 * The text being edited. `baseText` is the node text the user started from (or last saw after
 * a conflict); the save only goes out while the node still has that text, so a concurrent change
 * is never overwritten unseen. `rev` changes whenever the editor must start over.
 */
export interface EditSession {
  readonly nodeId: string;
  readonly baseText: string;
  readonly draft: string;
  readonly rev: number;
  /** The signed-in account that started the edit; the draft belongs to it alone. */
  readonly account: string | null;
}

function quote(text: string): string {
  const single = text.replace(/\s+/gu, ' ').trim();
  return single.length > QUOTE_MAX ? `${single.slice(0, QUOTE_MAX - 1)}…` : single;
}

/** True for store events about a text change; the editing layer explains those itself. */
export function isTextEvent(event: QueueEvent): boolean {
  return (
    (event.type === 'dropped' || event.type === 'rejected') &&
    event.intent.kind === 'node.update_text'
  );
}

const HINTS = {
  viewOnly: $localize`:@@mapEditor.hint.viewOnly:This map is view only.`,
  stopped: $localize`:@@mapEditor.hint.stopped:This map can no longer be changed from this page.`,
  rootDelete: $localize`:@@mapEditor.hint.rootDelete:The central node cannot be deleted.`,
  rootMove: $localize`:@@mapEditor.hint.rootMove:The central node stays where it is.`,
  ownBranch: $localize`:@@mapEditor.hint.ownBranch:A node cannot move into its own branch.`,
  linkPick: $localize`:@@mapEditor.hint.linkPick:Link mode: click the node to link to, or choose it with the arrow keys and press Enter. Esc cancels.`,
  linkNoTarget: $localize`:@@mapEditor.hint.linkNoTarget:Use the arrow keys to pick the node to link to, then press Enter.`,
  linkSelf: $localize`:@@mapEditor.hint.linkSelf:Pick a different node to link to.`,
  linkExists: $localize`:@@mapEditor.hint.linkExists:These nodes are already linked.`,
  linkMade: $localize`:@@mapEditor.hint.linkMade:Link added.`,
  nothingToUndo: $localize`:@@mapEditor.hint.nothingToUndo:Nothing to undo.`,
  nothingToRedo: $localize`:@@mapEditor.hint.nothingToRedo:Nothing to redo.`,
  notApplied: $localize`:@@mapEditor.hint.notApplied:That change no longer fits the map and was not made.`,
  branchChanged: $localize`:@@mapEditor.hint.branchChanged:The branch changed while you were deciding, so nothing was deleted. Check it and delete again.`,
} as const;

/**
 * The editing behaviour of the map page (spec 5.5), kept out of the template: creating,
 * editing, deleting and moving nodes, keyboard navigation, link mode, undo and redo. It talks
 * only to the stores; the page maps keys and pointer events onto these methods and keeps the
 * canvas in view.
 *
 * Concurrency: a text save is sent only while the node still has the text the user started
 * from; a delete is sent only while the branch is unchanged since the user decided. Drafts that
 * cannot be saved are kept (for another try, or across a page change) and never dropped silently.
 */
@Injectable()
export class MapEditing {
  private readonly store = inject(MapStore);
  private readonly viewState = inject(ViewStateStore);
  private readonly dialogs = inject(DialogService);
  private readonly toasts = inject(ToastService);
  private readonly keeper = inject(DraftKeeper);
  private readonly auth = inject(AuthStore);
  private readonly clipboard = inject(DOCUMENT).defaultView?.navigator.clipboard ?? null;
  private hintTimer: ReturnType<typeof setTimeout> | null = null;
  private revision = 0;
  /** Bumped on every account change; recovery actions from an older epoch do nothing. */
  private accountEpoch = 0;
  private account: string | null | undefined = undefined;
  private readonly recoveryToasts = new Set<number>();

  private readonly hintSignal = signal<EditorHint | null>(null);
  private readonly linkSourceSignal = signal<string | null>(null);
  private readonly linkTargetSignal = signal<string | null>(null);
  private readonly dragSignal = signal<DragState | null>(null);
  private readonly sessionSignal = signal<EditSession | null>(null);

  /** A short message over the canvas (link mode, refused drops, conflicts, nothing to undo). */
  readonly hint = this.hintSignal.asReadonly();
  /** The node a cross-link starts from while link mode is on. */
  readonly linkSource = this.linkSourceSignal.asReadonly();
  /** The link target picked with the keyboard in link mode. */
  readonly linkTarget = this.linkTargetSignal.asReadonly();
  readonly drag = this.dragSignal.asReadonly();
  /** The text being edited, if any. */
  readonly session = this.sessionSignal.asReadonly();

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
    const events = this.store.events.subscribe((event) => {
      this.onStoreEvent(event);
    });
    // The node under the editor was removed (by someone else, or by undo): keep the draft.
    effect(() => {
      const editing = this.store.editingNodeId();
      untracked(() => {
        const session = this.sessionSignal();
        if (session !== null && editing !== session.nodeId) {
          this.sessionSignal.set(null);
          if (session.draft !== session.baseText) {
            this.keepUnsaved(session.draft, 'removed');
          }
        }
      });
    });
    effect(() => {
      const id = this.auth.user()?.id ?? null;
      untracked(() => {
        if (this.account !== undefined && this.account !== id) {
          this.onAccountChange();
        }
        this.account = id;
      });
    });
    inject(DestroyRef).onDestroy(() => {
      // Leaving the editor: keep (and try to send) an unsaved draft before the socket closes.
      this.keepDraft(this.store.mapId());
      events.unsubscribe();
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

  /**
   * Starts editing `nodeId` (or the current node) from its current text, or from `draft` when a
   * kept draft is being resumed.
   */
  beginEdit(nodeId: string | null = this.current(), draft?: string): boolean {
    const node = nodeId === null ? undefined : this.store.nodes().get(nodeId);
    if (nodeId === null || node === undefined || !this.writable()) {
      return false;
    }
    if (this.store.selectedIds().at(-1) !== nodeId) {
      this.store.select([nodeId]);
    }
    this.sessionSignal.set({
      nodeId,
      baseText: node.text,
      draft: draft ?? node.text,
      rev: ++this.revision,
      account: this.userId(),
    });
    this.store.startEditing(nodeId);
    return this.store.editingNodeId() === nodeId;
  }

  /** The editor's text changed (kept outside the overlay so it survives the page). */
  updateDraft(text: string): void {
    const session = this.sessionSignal();
    if (session !== null && session.draft !== text) {
      this.sessionSignal.set({ ...session, draft: text });
    }
  }

  /**
   * Saves edited text as one `node.update_text`. When the node's text changed since editing
   * began, nothing is sent: the editor reopens with the draft and the hint quotes the new text,
   * so a second save replaces it knowingly. When changes are no longer allowed the draft is kept.
   */
  commitText(nodeId: string, text: string): void {
    const session = this.sessionSignal();
    if (session !== null && session.account !== this.userId()) {
      // Written under another account: never sent or kept as the current one.
      this.endSession();
      return;
    }
    const baseText = session?.nodeId === nodeId ? session.baseText : null;
    const node = this.store.nodes().get(nodeId);
    if (!this.canEdit()) {
      this.endSession();
      if (text !== (node?.text ?? baseText)) {
        this.keepUnsaved(text, 'stopped');
      }
      return;
    }
    if (node === undefined) {
      this.endSession();
      this.keepUnsaved(text, 'removed');
      return;
    }
    if (baseText !== null && node.text !== baseText && node.text !== text) {
      this.sessionSignal.set({
        nodeId,
        baseText: node.text,
        draft: text,
        rev: ++this.revision,
        account: session?.account ?? this.userId(),
      });
      this.showHint(
        $localize`:@@mapEditor.hint.textConflict:Someone changed this text to “${quote(node.text)}:theirs:” while you were editing. Your text is kept: Enter saves it over theirs, Esc keeps theirs.`,
        'warning',
        true,
      );
      return;
    }
    this.endSession();
    if (node.text !== text) {
      this.report(this.store.updateText(nodeId, text));
    }
  }

  /** Ends editing without sending anything. */
  cancelEdit(): void {
    this.endSession();
  }

  /**
   * Keeps an unsaved draft of the open map in memory for the signed-in account (the page is going
   * away or switching maps), so it can be offered back while the app stays open. Nothing goes to
   * browser storage; a full reload loses it.
   */
  keepDraft(mapId: string | null): void {
    const session = this.sessionSignal();
    if (mapId === null || session === null || session.draft === session.baseText) {
      return;
    }
    if (session.account !== this.userId()) {
      this.endSession();
      return;
    }
    const kept: KeptDraft = {
      nodeId: session.nodeId,
      text: session.draft,
      baseText: session.baseText,
    };
    this.keeper.keep(session.account, mapId, kept);
    // Best effort: also send it while the socket is still open. If it arrives, the kept copy
    // matches the node next time and is dropped silently.
    const node = this.store.nodes().get(session.nodeId);
    if (this.canEdit() && node?.text === session.baseText) {
      const sent = this.store.updateText(session.nodeId, session.draft);
      if (sent.ok) {
        // If the user stays (a cancelled navigation), later saves start from this text.
        this.sessionSignal.set({ ...session, baseText: session.draft });
      }
    }
  }

  /** Offers a kept draft of `mapId` back once the map is loaded. */
  offerKeptDraft(mapId: string): void {
    const kept = this.keeper.peek(this.userId(), mapId);
    if (kept === null) {
      return;
    }
    const draft = kept;
    const node = this.store.nodes().get(draft.nodeId);
    if (node?.text === draft.text) {
      this.forgetDraft(mapId);
      return;
    }
    const label = quote(node?.text ?? draft.baseText);
    this.showRecovery({
      tone: 'info',
      duration: null,
      message: $localize`:@@mapEditor.toast.keptDraft:You have unsaved text for “${label}:node:” from your last visit.`,
      actionLabel: $localize`:@@mapEditor.toast.restore:Restore`,
      action: () => {
        this.forgetDraft(mapId);
        if (!this.beginEdit(draft.nodeId, draft.text)) {
          this.keepUnsaved(draft.text, 'removed');
        }
      },
    });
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
   * Deletes the selected branches (not the root). Asks first when more than five nodes would go;
   * if the branch changed while the question was open, nothing is deleted. Resolves to the
   * number of nodes removed.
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
      const decided = this.branchState(roots);
      const confirmed = await this.dialogs.confirm({
        title: $localize`:@@mapEditor.delete.title:Delete ${count}:count: nodes?`,
        message: $localize`:@@mapEditor.delete.message:The selected branch and everything under it will be removed for everyone. You can undo this afterwards.`,
        confirmLabel: $localize`:@@mapEditor.delete.confirm:Delete`,
        tone: 'danger',
      });
      if (!confirmed || !this.writable()) {
        return 0;
      }
      if (this.branchState(roots) !== decided) {
        this.showHint(HINTS.branchChanged, 'warning');
        return 0;
      }
    }
    const next = nodes.get(roots[0] ?? '')?.parentId ?? null;
    let removed = 0;
    for (const id of roots) {
      const size = subtreeOf(id, childrenOf).size;
      if (this.report(this.store.deleteNode(id))) {
        removed += size;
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
    this.linkTargetSignal.set(null);
    this.showHint(HINTS.linkPick, 'info', true);
    return true;
  }

  /** Moves the keyboard link target through the tree (link mode only). */
  moveLinkTarget(direction: NavDirection): string | null {
    const source = this.linkSourceSignal();
    if (source === null) {
      return null;
    }
    const from = this.linkTargetSignal() ?? source;
    const target = navigate(this.store.visibleTree(), from, direction);
    if (target === null) {
      return from;
    }
    this.linkTargetSignal.set(target);
    const label = quote(this.store.nodes().get(target)?.text ?? '');
    this.showHint(
      target === source
        ? HINTS.linkSelf
        : $localize`:@@mapEditor.hint.linkTarget:Link to “${label}:node:”: Enter links, Esc cancels.`,
      'info',
      true,
    );
    return target;
  }

  /** Links to the keyboard target (link mode only). */
  confirmLinkTarget(): boolean {
    const target = this.linkTargetSignal();
    if (target === null) {
      this.showHint(HINTS.linkNoTarget, 'info', true);
      return false;
    }
    return this.completeLink(target);
  }

  /** Creates the link from the link-mode source to `targetId` and leaves link mode. */
  completeLink(targetId: string): boolean {
    const source = this.linkSourceSignal();
    if (source === null) {
      return false;
    }
    if (!this.writable()) {
      this.leaveLinkMode();
      return false;
    }
    if (source === targetId) {
      this.showHint(HINTS.linkSelf, 'warning', true);
      return false;
    }
    this.leaveLinkMode();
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
      this.leaveLinkMode();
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
    if (plan.move !== null && this.writable()) {
      this.report(this.store.moveNode(drag.nodeId, plan.move.parentId, plan.move.afterId));
      this.store.select([drag.nodeId]);
    }
    return true;
  }

  /** True when changes are allowed; otherwise explains why not. */
  writable(): boolean {
    if (this.canEdit()) {
      return true;
    }
    this.showHint(this.store.canEdit() ? HINTS.stopped : HINTS.viewOnly, 'warning');
    return false;
  }

  private created(created: { nodeId: string; result: SubmitResult }): string | null {
    if (!this.report(created.result)) {
      return null;
    }
    this.store.select([created.nodeId]);
    this.beginEdit(created.nodeId);
    return created.nodeId;
  }

  private endSession(): void {
    const conflict = this.sessionSignal() !== null && this.hintSignal()?.tone === 'warning';
    this.sessionSignal.set(null);
    this.store.stopEditing();
    if (conflict) {
      this.clearHint();
    }
  }

  private leaveLinkMode(): void {
    this.linkSourceSignal.set(null);
    this.linkTargetSignal.set(null);
  }

  /** Everything about the branches that a delete would remove, as one comparable string. */
  private branchState(roots: readonly string[]): string {
    const nodes = this.store.nodes();
    const childrenOf = (id: string): readonly string[] => this.store.childrenOf(id);
    const parts: string[] = [];
    const ids = new Set<string>();
    for (const root of roots) {
      for (const id of subtreeOf(root, childrenOf)) {
        ids.add(id);
      }
    }
    for (const id of [...ids].sort()) {
      const node: NodeVM | undefined = nodes.get(id);
      parts.push(
        node === undefined
          ? `${id}:gone`
          : `${id}:${String(node.version)}:${node.parentId ?? ''}:${node.position}:${node.text}`,
      );
    }
    for (const link of this.store.links().values()) {
      if (ids.has(link.sourceId) || ids.has(link.targetId)) {
        parts.push(`${link.id}:${String(link.version)}`);
      }
    }
    return parts.join('|');
  }

  /** A text change the server refused (or that no longer applied) keeps its draft. */
  private onStoreEvent(event: QueueEvent): void {
    if (
      (event.type === 'dropped' || event.type === 'rejected') &&
      event.intent.kind === 'node.update_text'
    ) {
      const { node_id: nodeId, text } = event.intent.payload;
      const node = this.store.nodes().get(nodeId);
      if (node === undefined) {
        this.keepUnsaved(text, 'removed');
        return;
      }
      this.showRecovery({
        tone: 'error',
        message: $localize`:@@mapEditor.toast.textKept:Your text for “${quote(node.text)}:node:” was not saved because someone changed it at the same time. Your text was kept.`,
        actionLabel: $localize`:@@mapEditor.toast.editAgain:Edit again`,
        action: () => {
          if (!this.beginEdit(nodeId, text)) {
            this.keepUnsaved(text, 'removed');
          }
        },
      });
    }
  }

  /** Tells the user their text could not be saved and lets them copy it. */
  private keepUnsaved(text: string, cause: 'stopped' | 'removed'): void {
    this.showRecovery({
      tone: 'error',
      message:
        cause === 'stopped'
          ? $localize`:@@mapEditor.toast.unsavedStopped:This map can no longer be edited, so your text was not saved.`
          : $localize`:@@mapEditor.toast.unsavedRemoved:The node you were editing is gone, so your text was not saved.`,
      actionLabel: $localize`:@@mapEditor.toast.copyText:Copy text`,
      action: () => {
        void this.clipboard?.writeText(text).catch(() => undefined);
      },
    });
  }

  /**
   * Shows a toast whose action holds a draft. It is dismissed, and its action disarmed, when the
   * signed-in account changes, so the text never reaches another account.
   */
  private showRecovery(options: ToastOptions): void {
    const epoch = this.accountEpoch;
    const action = options.action;
    const id = this.toasts.show({
      ...options,
      ...(action === undefined
        ? {}
        : {
            action: () => {
              if (epoch === this.accountEpoch) {
                action();
              }
            },
          }),
    });
    this.recoveryToasts.add(id);
  }

  /** Another account signed in, or the user signed out: drop everything written before. */
  private onAccountChange(): void {
    this.accountEpoch += 1;
    for (const id of this.recoveryToasts) {
      this.toasts.dismiss(id);
    }
    this.recoveryToasts.clear();
    if (this.sessionSignal() !== null) {
      this.sessionSignal.set(null);
      this.store.stopEditing();
    }
    this.leaveLinkMode();
    this.dragSignal.set(null);
    this.clearHint();
  }

  private forgetDraft(mapId: string): void {
    this.keeper.forget(this.userId(), mapId);
  }

  private userId(): string | null {
    return this.auth.user()?.id ?? null;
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
