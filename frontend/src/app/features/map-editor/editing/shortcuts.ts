/**
 * The editor's keyboard map (spec 5.5). Resolution is pure so every row of the table can be
 * tested on its own; the page decides what each action does.
 *
 * Single-key shortcuts (Tab, Enter, arrows, Space, L, F2, Delete, Escape, ?) are resolved only
 * for key presses on the canvas itself (WCAG 2.1.4). Tab and Shift+Tab without a selection are
 * left to the browser, so focus can always leave the canvas (WCAG 2.1.2).
 */

export type ShortcutAction =
  | 'create-child'
  | 'create-sibling'
  | 'edit'
  | 'escape'
  | 'delete'
  | 'undo'
  | 'redo'
  | 'go-parent'
  | 'go-child'
  | 'go-previous'
  | 'go-next'
  | 'toggle-collapse'
  | 'link-mode'
  | 'palette'
  | 'export'
  | 'help';

/** The key fields of a keyboard event the resolver reads. */
export interface KeyInput {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
}

export interface ShortcutContext {
  /** The press happened on the canvas host (not in the text editor or another control). */
  readonly onCanvas: boolean;
  /** At least one node is selected. */
  readonly hasSelection: boolean;
}

function isMod(event: KeyInput): boolean {
  return event.ctrlKey || event.metaKey;
}

/** Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z and Ctrl+Y; usable anywhere outside text fields. */
export function resolveHistoryShortcut(event: KeyInput): 'undo' | 'redo' | null {
  if (!isMod(event) || event.altKey) {
    return null;
  }
  const key = event.key.toLowerCase();
  if (key === 'z') {
    return event.shiftKey ? 'redo' : 'undo';
  }
  if (key === 'y' && event.ctrlKey && !event.shiftKey) {
    return 'redo';
  }
  return null;
}

/** The action for a key press, or null when the browser should handle it. */
export function resolveShortcut(event: KeyInput, context: ShortcutContext): ShortcutAction | null {
  const history = resolveHistoryShortcut(event);
  if (history !== null) {
    return history;
  }
  if (isMod(event) && !event.altKey && !event.shiftKey) {
    const key = event.key.toLowerCase();
    if (key === 'k') {
      return 'palette';
    }
    if (key === 'e') {
      return 'export';
    }
  }
  if (!context.onCanvas || isMod(event) || event.altKey) {
    return null;
  }
  switch (event.key) {
    case 'Tab':
      // Without a selection (or with Shift) Tab moves focus on: no keyboard trap.
      return context.hasSelection && !event.shiftKey ? 'create-child' : null;
    case 'Enter':
      return context.hasSelection && !event.shiftKey ? 'create-sibling' : null;
    case 'F2':
      return context.hasSelection ? 'edit' : null;
    case 'Escape':
      return 'escape';
    case 'Delete':
    case 'Backspace':
      return context.hasSelection ? 'delete' : null;
    case 'ArrowLeft':
      return 'go-parent';
    case 'ArrowRight':
      return 'go-child';
    case 'ArrowUp':
      return 'go-previous';
    case 'ArrowDown':
      return 'go-next';
    case ' ':
    case 'Spacebar':
      return context.hasSelection ? 'toggle-collapse' : null;
    case 'l':
    case 'L':
      return context.hasSelection && !event.shiftKey ? 'link-mode' : null;
    case '?':
      return 'help';
    default:
      return null;
  }
}

/**
 * Keys of link mode (spec 5.5, L): arrows move the target through the tree, Enter links to it,
 * Escape leaves link mode. Other keys keep their usual meaning.
 */
export function resolveLinkModeKey(
  event: KeyInput,
): 'parent' | 'child' | 'previous' | 'next' | 'confirm' | 'cancel' | null {
  if (isMod(event) || event.altKey || event.shiftKey) {
    return null;
  }
  switch (event.key) {
    case 'ArrowLeft':
      return 'parent';
    case 'ArrowRight':
      return 'child';
    case 'ArrowUp':
      return 'previous';
    case 'ArrowDown':
      return 'next';
    case 'Enter':
      return 'confirm';
    case 'Escape':
      return 'cancel';
    default:
      return null;
  }
}

export interface ShortcutRow {
  /** Key labels, each rendered as a <kbd>. Alternatives are separate entries. */
  readonly keys: readonly (readonly string[])[];
  readonly description: string;
}

export interface ShortcutGroup {
  readonly title: string;
  readonly rows: readonly ShortcutRow[];
}

const MOD = $localize`:@@mapEditor.keys.mod:Ctrl/Cmd`;

/** The in-app shortcut reference, grouped for the help dialog. */
export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    title: $localize`:@@mapEditor.help.group.edit:Editing`,
    rows: [
      {
        keys: [['Tab']],
        description: $localize`:@@mapEditor.help.child:Add a child to the selected node`,
      },
      {
        keys: [['Enter']],
        description: $localize`:@@mapEditor.help.sibling:Add a sibling after the selected node; while editing, save the text`,
      },
      {
        keys: [['Shift', 'Enter']],
        description: $localize`:@@mapEditor.help.newline:New line while editing`,
      },
      {
        keys: [['F2']],
        description: $localize`:@@mapEditor.help.edit:Edit the selected node (or double-click it)`,
      },
      {
        keys: [['Esc']],
        description: $localize`:@@mapEditor.help.escape:Cancel editing, link mode or a drag; otherwise clear the selection`,
      },
      {
        keys: [['Delete'], ['Backspace']],
        description: $localize`:@@mapEditor.help.delete:Delete the selected branch (asks first above 5 nodes)`,
      },
      {
        keys: [[MOD, 'Z']],
        description: $localize`:@@mapEditor.help.undo:Undo your last change`,
      },
      {
        keys: [[MOD, 'Shift', 'Z']],
        description: $localize`:@@mapEditor.help.redo:Redo`,
      },
      {
        keys: [['L']],
        description: $localize`:@@mapEditor.help.link:Link the selected node: then click the target node`,
      },
      {
        keys: [['←', '↑', '↓', '→'], ['Enter']],
        description: $localize`:@@mapEditor.help.linkKeys:In link mode: pick the target with the arrows, Enter links, Esc cancels`,
      },
    ],
  },
  {
    title: $localize`:@@mapEditor.help.group.move:Moving around`,
    rows: [
      {
        keys: [['←'], ['→']],
        description: $localize`:@@mapEditor.help.parentChild:Go to the parent or the first child`,
      },
      {
        keys: [['↑'], ['↓']],
        description: $localize`:@@mapEditor.help.siblings:Go to the previous or next sibling`,
      },
      {
        keys: [['Space']],
        description: $localize`:@@mapEditor.help.collapse:Fold or unfold the selected branch (only for you)`,
      },
      {
        keys: [[MOD, 'K']],
        description: $localize`:@@mapEditor.help.palette:Search nodes and jump to one`,
      },
      {
        keys: [[MOD, 'E']],
        description: $localize`:@@mapEditor.help.export:Export the map`,
      },
      {
        keys: [['?']],
        description: $localize`:@@mapEditor.help.help:Show these shortcuts`,
      },
    ],
  },
];

/** How keyboard focus leaves the canvas; shown in the help dialog (WCAG 2.1.2). */
export const KEYBOARD_EXIT_HINT = $localize`:@@mapEditor.help.exit:Single-key shortcuts work while the map canvas has focus. To leave the canvas, press Esc to clear the selection, then Tab or Shift+Tab. Shift+Tab always moves focus back.`;
