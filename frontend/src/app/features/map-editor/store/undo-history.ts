import type { CanonicalOperation } from '../../../core/ws/generated/messages';

/** The server considers only the actor's latest 100 normal and redo operations for undo. */
export const UNDO_WINDOW = 100;

interface UndoEntry {
  readonly seq: number;
  undone: boolean;
}

/**
 * Local mirror of the server's undo/redo eligibility for one actor, built from the canonical
 * operations applied in this session (in sequence order). It yields the `expected_target_seq`
 * for the next undo or redo; the server remains the authority and answers `UNDO_CONFLICT`
 * when this mirror is out of date.
 */
export class UndoHistory {
  private readonly window: UndoEntry[] = [];
  private readonly redoStack: number[] = [];

  /** Records an applied canonical operation. Operations of other actors are ignored. */
  observe(op: CanonicalOperation, actorId: string): void {
    if (op.actor_id !== actorId) {
      return;
    }
    if (op.undo_of_seq !== null) {
      const target = this.window.find((entry) => entry.seq === op.undo_of_seq);
      if (target !== undefined) {
        target.undone = true;
      }
      this.redoStack.push(op.seq);
      return;
    }
    if (op.redo_of_seq !== null) {
      const index = this.redoStack.lastIndexOf(op.redo_of_seq);
      if (index >= 0) {
        this.redoStack.splice(index, 1);
      }
    } else {
      // A new normal operation clears the redo chain.
      this.redoStack.length = 0;
    }
    this.window.push({ seq: op.seq, undone: false });
    if (this.window.length > UNDO_WINDOW) {
      this.window.shift();
    }
  }

  /** Sequence of the operation the next undo targets, or null when nothing is known. */
  undoTarget(): number | null {
    let target: number | null = null;
    for (const entry of this.window) {
      if (!entry.undone) {
        target = entry.seq;
      }
    }
    return target;
  }

  /** Sequence of the undo operation the next redo reverses, or null. */
  redoTarget(): number | null {
    return this.redoStack.at(-1) ?? null;
  }

  clear(): void {
    this.window.length = 0;
    this.redoStack.length = 0;
  }
}
