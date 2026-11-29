import {
  resolveLinkModeKey,
  KEYBOARD_EXIT_HINT,
  type KeyInput,
  resolveHistoryShortcut,
  resolveShortcut,
  SHORTCUT_GROUPS,
  type ShortcutContext,
} from './shortcuts';

function key(name: string, modifiers: Partial<Omit<KeyInput, 'key'>> = {}): KeyInput {
  return {
    key: name,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...modifiers,
  };
}

const SELECTED: ShortcutContext = { onCanvas: true, hasSelection: true };
const EMPTY: ShortcutContext = { onCanvas: true, hasSelection: false };
const ELSEWHERE: ShortcutContext = { onCanvas: false, hasSelection: true };

describe('resolveShortcut (spec 5.5)', () => {
  it.each([
    ['Tab', {}, 'create-child'],
    ['Enter', {}, 'create-sibling'],
    ['F2', {}, 'edit'],
    ['Escape', {}, 'escape'],
    ['Delete', {}, 'delete'],
    ['Backspace', {}, 'delete'],
    ['ArrowLeft', {}, 'go-parent'],
    ['ArrowRight', {}, 'go-child'],
    ['ArrowUp', {}, 'go-previous'],
    ['ArrowDown', {}, 'go-next'],
    [' ', {}, 'toggle-collapse'],
    ['Spacebar', {}, 'toggle-collapse'],
    ['l', {}, 'link-mode'],
    ['L', {}, 'link-mode'],
    ['?', { shiftKey: true }, 'help'],
    ['z', { ctrlKey: true }, 'undo'],
    ['z', { metaKey: true }, 'undo'],
    ['Z', { ctrlKey: true, shiftKey: true }, 'redo'],
    ['z', { metaKey: true, shiftKey: true }, 'redo'],
    ['y', { ctrlKey: true }, 'redo'],
    ['k', { ctrlKey: true }, 'palette'],
    ['K', { metaKey: true }, 'palette'],
    ['e', { ctrlKey: true }, 'export'],
  ] as const)('maps %s %o on the canvas with a selection to %s', (name, modifiers, action) => {
    expect(resolveShortcut(key(name, modifiers), SELECTED)).toBe(action);
  });

  it('leaves Tab and Shift+Tab to the browser without a selection (no keyboard trap)', () => {
    expect(resolveShortcut(key('Tab'), EMPTY)).toBeNull();
    expect(resolveShortcut(key('Tab', { shiftKey: true }), EMPTY)).toBeNull();
    expect(resolveShortcut(key('Tab', { shiftKey: true }), SELECTED)).toBeNull();
  });

  it('needs a selection for node actions, but not for navigation, Escape or help', () => {
    for (const name of ['Enter', 'F2', 'Delete', 'Backspace', ' ', 'l']) {
      expect(resolveShortcut(key(name), EMPTY)).toBeNull();
    }
    expect(resolveShortcut(key('ArrowDown'), EMPTY)).toBe('go-next');
    expect(resolveShortcut(key('Escape'), EMPTY)).toBe('escape');
    expect(resolveShortcut(key('?'), EMPTY)).toBe('help');
  });

  it('keeps single-key shortcuts to the canvas (WCAG 2.1.4)', () => {
    for (const name of ['Tab', 'Enter', 'ArrowLeft', ' ', 'l', 'Delete', 'F2', '?', 'Escape']) {
      expect(resolveShortcut(key(name), ELSEWHERE)).toBeNull();
    }
    expect(resolveShortcut(key('z', { ctrlKey: true }), ELSEWHERE)).toBe('undo');
    expect(resolveShortcut(key('k', { ctrlKey: true }), ELSEWHERE)).toBe('palette');
  });

  it('ignores other modified and unknown keys', () => {
    expect(resolveShortcut(key('Enter', { shiftKey: true }), SELECTED)).toBeNull();
    expect(resolveShortcut(key('L', { shiftKey: true }), SELECTED)).toBeNull();
    expect(resolveShortcut(key('l', { ctrlKey: true }), SELECTED)).toBeNull();
    expect(resolveShortcut(key('ArrowLeft', { altKey: true }), SELECTED)).toBeNull();
    expect(resolveShortcut(key('k', { ctrlKey: true, shiftKey: true }), SELECTED)).toBeNull();
    expect(resolveShortcut(key('x'), SELECTED)).toBeNull();
    expect(resolveHistoryShortcut(key('z', { ctrlKey: true, altKey: true }))).toBeNull();
    expect(resolveHistoryShortcut(key('y', { metaKey: true }))).toBeNull();
    expect(resolveHistoryShortcut(key('z'))).toBeNull();
  });

  it('documents every shortcut and the way out of the canvas', () => {
    const described = SHORTCUT_GROUPS.flatMap((group) => group.rows).length;
    expect(described).toBe(16);
    expect(KEYBOARD_EXIT_HINT).toContain('Tab');
    expect(KEYBOARD_EXIT_HINT).toContain('Esc');
  });
});

describe('resolveLinkModeKey (P5-W3-06)', () => {
  it.each([
    ['ArrowLeft', 'parent'],
    ['ArrowRight', 'child'],
    ['ArrowUp', 'previous'],
    ['ArrowDown', 'next'],
    ['Enter', 'confirm'],
    ['Escape', 'cancel'],
    ['Tab', null],
  ] as const)('maps %s to %s', (name, action) => {
    expect(resolveLinkModeKey(key(name))).toBe(action);
  });

  it('leaves modified keys alone', () => {
    expect(resolveLinkModeKey(key('Enter', { shiftKey: true }))).toBeNull();
    expect(resolveLinkModeKey(key('ArrowUp', { ctrlKey: true }))).toBeNull();
  });
});
