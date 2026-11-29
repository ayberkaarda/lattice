import { UNDO_WINDOW, UndoHistory } from './undo-history';
import { ME, OTHER, settingsOp } from './testing/store-fixtures';

function mine(seq: number, meta: { undo_of_seq?: number; redo_of_seq?: number } = {}) {
  return settingsOp(seq, { actor_id: ME, ...meta });
}

describe('UndoHistory', () => {
  it('targets the newest own operation and ignores other actors', () => {
    const history = new UndoHistory();
    expect(history.undoTarget()).toBeNull();
    history.observe(mine(1), ME);
    history.observe(settingsOp(2, { actor_id: OTHER }), ME);
    expect(history.undoTarget()).toBe(1);
    expect(history.redoTarget()).toBeNull();
  });

  it('walks back through consecutive undos and offers redo of the latest undo', () => {
    const history = new UndoHistory();
    history.observe(mine(1), ME);
    history.observe(mine(2), ME);
    history.observe(mine(3, { undo_of_seq: 2 }), ME);
    expect(history.undoTarget()).toBe(1);
    expect(history.redoTarget()).toBe(3);
    history.observe(mine(4, { undo_of_seq: 1 }), ME);
    expect(history.undoTarget()).toBeNull();
    expect(history.redoTarget()).toBe(4);
  });

  it('makes a redo undoable and pops it from the redo chain', () => {
    const history = new UndoHistory();
    history.observe(mine(1), ME);
    history.observe(mine(2, { undo_of_seq: 1 }), ME);
    history.observe(mine(3, { redo_of_seq: 2 }), ME);
    expect(history.redoTarget()).toBeNull();
    expect(history.undoTarget()).toBe(3);
  });

  it('clears the redo chain on a new normal operation, not on another actor', () => {
    const history = new UndoHistory();
    history.observe(mine(1), ME);
    history.observe(mine(2, { undo_of_seq: 1 }), ME);
    history.observe(settingsOp(3, { actor_id: OTHER }), ME);
    expect(history.redoTarget()).toBe(2);
    history.observe(mine(4), ME);
    expect(history.redoTarget()).toBeNull();
    history.observe(mine(5, { redo_of_seq: 99 }), ME);
    expect(history.undoTarget()).toBe(5);
  });

  it('counts undone entries toward the window of 100', () => {
    const history = new UndoHistory();
    for (let seq = 1; seq <= UNDO_WINDOW + 1; seq += 1) {
      history.observe(mine(seq), ME);
    }
    for (let seq = UNDO_WINDOW + 1; seq >= 2; seq -= 1) {
      history.observe(mine(1000 + seq, { undo_of_seq: seq }), ME);
    }
    // Seq 1 fell out of the window.
    expect(history.undoTarget()).toBeNull();
    history.clear();
    expect(history.redoTarget()).toBeNull();
  });

  it('records undos of unknown targets for redo', () => {
    const history = new UndoHistory();
    history.observe(mine(7, { undo_of_seq: 3 }), ME);
    expect(history.redoTarget()).toBe(7);
  });
});
