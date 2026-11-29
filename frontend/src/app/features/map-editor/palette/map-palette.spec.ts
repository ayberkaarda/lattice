import { InteractivityChecker } from '@angular/cdk/a11y';
import { Listbox } from '@angular/aria/listbox';
import { Component, getDebugNode, Injectable, signal, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { fireEvent, render, screen } from '@testing-library/angular';

import type { HelloMessage } from '../../../core/ws/generated/messages';
import { MapStore } from '../store/map.store';
import {
  MAP_DATA_SOURCE,
  MAP_SCHEDULER,
  MAP_TRANSPORT,
  VIEW_STATE_DATA_SOURCE,
} from '../store/ports';
import {
  A,
  B,
  C,
  CLIENT,
  D,
  FakeDataSource,
  FakeScheduler,
  FakeTransport,
  flush,
  MAP_ID,
  node,
  ROOT,
  snapshot,
} from '../store/testing/store-fixtures';
import { ViewStateStore } from '../store/view-state.store';
import { MapPalette } from './map-palette';
import { highlight, normalize, paletteEntries, searchNodes } from './palette-search';

@Injectable()
class LayoutFreeChecker extends InteractivityChecker {
  override isVisible(): boolean {
    return true;
  }
}

const HELLO: HelloMessage = {
  type: 'hello',
  connection_id: 'conn-a',
  version: 5,
  role: 'viewer',
  presence: [],
};

@Component({
  imports: [MapPalette],
  template: `<button type="button">Canvas</button>
    <app-map-palette [shortcut]="shortcut()" (jump)="jumps.push($event)" />`,
})
class Host {
  readonly palette = viewChild.required(MapPalette);
  readonly jumps: string[] = [];
  readonly shortcut = signal(true);
}

beforeEach(() => {
  vi.useRealTimers();
});

async function setup(collapsed: string[] = []) {
  const transport = new FakeTransport();
  const data = new FakeDataSource();
  const view = await render(Host, {
    providers: [
      MapStore,
      ViewStateStore,
      { provide: InteractivityChecker, useClass: LayoutFreeChecker },
      { provide: MAP_TRANSPORT, useValue: transport },
      { provide: MAP_DATA_SOURCE, useValue: data },
      { provide: VIEW_STATE_DATA_SOURCE, useValue: data },
      { provide: MAP_SCHEDULER, useValue: new FakeScheduler() },
    ],
  });
  const store = TestBed.inject(MapStore);
  store.open(MAP_ID, { clientId: CLIENT });
  transport.emit(HELLO);
  data.snapshots[0]?.resolve(
    snapshot(5, {
      nodes: [
        node(ROOT, null, 'V', { text: 'Product plan' }),
        node(A, ROOT, 'H', { text: 'Research' }),
        node(C, A, 'V', { text: 'User interviews' }),
        node(B, ROOT, 'V', { text: 'Interface' }),
        node(D, B, 'V', { text: 'Café menu' }),
      ],
      links: [],
    }),
  );
  data.collapsedCalls[0]?.resolve(collapsed);
  await flush();
  const stable = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve));
    await view.fixture.whenStable();
  };
  await stable();
  return { ...view, store, data, stable, host: view.fixture.componentInstance };
}

function input(): HTMLInputElement {
  return screen.getByRole('combobox', { name: 'Search nodes' });
}

function options(): string[] {
  return screen
    .queryAllByRole('option')
    .map((option) => option.querySelector('.label')?.textContent.trim() ?? '');
}

function paths(): string[] {
  return screen
    .queryAllByRole('option')
    .map((option) => option.querySelector('.path')?.textContent.trim() ?? '');
}

function active(): HTMLElement | null {
  const id = input().getAttribute('aria-activedescendant');
  return id === null ? null : document.getElementById(id);
}

async function type(text: string, stable: () => Promise<void>): Promise<void> {
  fireEvent.input(input(), { target: { value: text } });
  await stable();
}

/**
 * Types `text` and presses `keys` with native events and no change detection in between, so
 * every key arrives before the filtered list has rendered (a fast typist within one frame).
 */
function burst(text: string, keys: readonly string[]): void {
  const box = input();
  box.value = text;
  box.dispatchEvent(new Event('input', { bubbles: true }));
  for (const name of keys) {
    box.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
  }
}

async function key(name: string, stable: () => Promise<void>): Promise<void> {
  fireEvent.keyDown(input(), { key: name });
  await stable();
}

describe('MapPalette', () => {
  it('opens on Ctrl+K with every node listed and the first one active', async () => {
    const { stable } = await setup();
    screen.getByRole('button', { name: 'Canvas' }).focus();

    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    await stable();

    expect(screen.getByRole('dialog', { name: 'Jump to a node' })).toBeTruthy();
    expect(document.activeElement).toBe(input());
    expect(input().getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('listbox', { name: 'Matching nodes' })).toBeTruthy();
    expect(options()).toEqual([
      'Product plan',
      'Research',
      'User interviews',
      'Interface',
      'Café menu',
    ]);
    expect(paths()).toEqual([
      '',
      'Product plan',
      'Product plan › Research',
      'Product plan',
      'Product plan › Interface',
    ]);
    expect(active()?.textContent).toContain('Product plan');
    expect(screen.getByRole('status').textContent).toBe('5 nodes');
  });

  it('filters as the user types and jumps with Enter', async () => {
    const { store, stable, host } = await setup();
    const opener = screen.getByRole('button', { name: 'Canvas' });
    opener.focus();
    const result = host.palette().open();
    await stable();

    await type('inter', stable);
    // A label prefix ranks above a match at a word start.
    expect(options()).toEqual(['Interface', 'User interviews']);
    expect(screen.getByRole('status').textContent).toBe('2 nodes');
    expect(document.querySelector('mark')?.textContent).toBe('Inter');
    expect(active()?.textContent).toContain('Interface');

    await key('ArrowDown', stable);
    expect(active()?.textContent).toContain('User interviews');
    await key('Enter', stable);

    expect(await result).toBe(C);
    expect(store.selectedIds()).toEqual([C]);
    expect(host.jumps).toEqual([C]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('replays held keys in order and stops at the first Enter', async () => {
    const { stable, host } = await setup();
    const result = host.palette().open();
    await stable();

    // Results for 'e': Research, User interviews, Interface, Café menu.
    burst('e', ['ArrowDown', 'Enter', 'ArrowDown']);
    await stable();

    // Enter picks the option the first ArrowDown reached; the later ArrowDown is dropped.
    expect(await result).toBe(C);
  });

  it('drops held keys when the text changes again before the list renders', async () => {
    const { stable, host } = await setup();
    const result = host.palette().open();
    await stable();

    burst('e', ['ArrowDown', 'ArrowDown', 'ArrowDown']);
    burst('inter', []);
    await stable();

    // The presses belonged to the results for 'e', which were never shown.
    expect(options()).toEqual(['Interface', 'User interviews']);
    expect(active()?.textContent).toContain('Interface');
    await key('Enter', stable);
    expect(await result).toBe(B);
  });

  it('leaves keys that belong to an input method composition alone', async () => {
    const { stable, host } = await setup();
    void host.palette().open();
    await stable();

    // While the new list is pending, and once it is shown.
    for (const pending of [true, false]) {
      const composing = [
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, isComposing: true }),
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }),
        // Safari sends the Enter that ends a composition with keyCode 229 after compositionend.
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only signal for it.
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, keyCode: 229 }),
      ];
      burst(pending ? 'inter' : input().value, []);
      if (!pending) {
        await stable();
      }
      for (const event of composing) {
        input().dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
      }
      await stable();

      expect(host.palette().isOpen).toBe(true);
      expect(active()?.textContent).toContain('Interface');
    }
  });

  it('reads the option order the listbox navigates by', async () => {
    const { stable, host } = await setup();
    void host.palette().open();
    await stable();
    await type('inter', stable);

    // The replay waits for this order to match the results; it is an underscored member of
    // @angular/aria's Listbox, so an upgrade that drops it must fail here, not silently.
    const element = screen.getByRole('listbox', { name: 'Matching nodes' });
    const listbox = getDebugNode(element)?.injector.get<Listbox<string>>(Listbox);
    expect(typeof listbox?._collection.orderedItems).toBe('function');
    expect(listbox?._collection.orderedItems().map((option) => option.value())).toEqual([B, C]);
  });

  it('keeps an arrow press that lands in the same frame as the typing', async () => {
    const { store, stable, host } = await setup();
    const result = host.palette().open();
    await stable();

    // Native events with no change detection in between: the keydown arrives before the
    // filtered list has rendered, as when a fast typist presses ArrowDown right after a key.
    const box = input();
    box.value = 'inter';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await stable();

    expect(options()).toEqual(['Interface', 'User interviews']);
    expect(active()?.textContent).toContain('User interviews');
    await key('Enter', stable);

    expect(await result).toBe(C);
    expect(store.selectedIds()).toEqual([C]);
  });

  it('keeps several arrow presses and an Enter made before the list renders', async () => {
    const { stable, host } = await setup();
    const result = host.palette().open();
    await stable();
    await key('ArrowDown', stable);
    expect(active()?.textContent).toContain('Research');

    // 'e' keeps the remaining options in place; 'inter' also swaps the two that are left.
    const box = input();
    for (const [text, keys, chosen] of [
      ['e', ['ArrowDown', 'ArrowDown', 'ArrowUp', 'ArrowUp', 'ArrowUp'], 'Café menu'],
      ['inter', ['ArrowUp', 'ArrowUp', 'ArrowUp'], 'User interviews'],
    ] as const) {
      box.value = text;
      box.dispatchEvent(new Event('input', { bubbles: true }));
      for (const name of keys) {
        box.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
      }
      await stable();
      // Counted from the first match, wrapping at either end like a single press does.
      expect(active()?.textContent).toContain(chosen);
    }

    box.value = 'research';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await stable();

    // Enter right after typing picks the best match of the new text, not the old active one.
    expect(await result).toBe(A);
  });

  it('matches without accents or case and picks with a click', async () => {
    const { stable, host } = await setup();
    const result = host.palette().open();
    await stable();

    await type('CAFE', stable);
    expect(options()).toHaveLength(1);
    fireEvent.click(screen.getByRole('option'));
    await stable();

    expect(await result).toBe(D);
  });

  it('says when nothing matches and closes on Escape without jumping', async () => {
    const { store, stable, host } = await setup();
    const result = host.palette().open();
    await stable();

    await type('zzz', stable);
    expect(options()).toEqual([]);
    expect(screen.getByRole('status').textContent).toBe('No node matches “zzz”.');

    fireEvent.keyDown(input(), { key: 'Escape' });
    await stable();
    expect(await result).toBeUndefined();
    expect(store.selectedIds()).toEqual([]);
    expect(host.jumps).toEqual([]);
  });

  it('opens folded branches above the chosen node', async () => {
    const { data, stable, host } = await setup([A]);
    const result = host.palette().open();
    await stable();

    await type('interviews', stable);
    expect(screen.getByRole('option').querySelector('.folded')?.textContent).toBe(
      'in a folded branch',
    );
    await key('Enter', stable);

    expect(await result).toBe(C);
    expect(data.writes.map((write) => [write.nodeId, write.collapsed])).toEqual([[A, false]]);
  });

  it('opens once at a time and can leave Ctrl+K alone', async () => {
    const { fixture, stable, host } = await setup();
    fireEvent.keyDown(document, { key: 'K', metaKey: true });
    await stable();
    expect(host.palette().isOpen).toBe(true);
    expect(await host.palette().open()).toBeUndefined();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.keyDown(input(), { key: 'Escape' });
    await stable();

    fireEvent.keyDown(document, { key: 'k', ctrlKey: true, altKey: true });
    await stable();
    expect(screen.queryByRole('dialog')).toBeNull();

    host.shortcut.set(false);
    fixture.detectChanges();
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    await stable();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('palette search', () => {
  const nodes = new Map(
    [
      [ROOT, null, 'Plan'],
      [A, ROOT, 'Über research'],
      [B, ROOT, 'Search engine'],
      [C, A, 'Research'],
    ].map(([id, parentId, text]) => [
      id ?? '',
      {
        id: id ?? '',
        parentId: parentId ?? null,
        position: 'V',
        text: text ?? '',
        style: {},
        version: 1,
      },
    ]),
  );
  const index = new Map<string | null, readonly string[]>([
    [null, [ROOT]],
    [ROOT, [A, B]],
    [A, [C]],
  ]);

  it('lists nodes in outline order with paths and folded ancestors', () => {
    const entries = paletteEntries(nodes, index, ROOT, new Set([A]));
    expect(entries.map((entry) => entry.label)).toEqual([
      'Plan',
      'Über research',
      'Research',
      'Search engine',
    ]);
    expect(entries[2]).toMatchObject({ path: ['Plan', 'Über research'], depth: 2, hidden: true });
    expect(entries[2]?.foldedAncestors).toEqual([A]);
    expect(paletteEntries(nodes, index, null, new Set())).toEqual([]);
  });

  it('ranks exact, prefix, word start, then inner matches', () => {
    const entries = paletteEntries(nodes, index, ROOT, new Set());
    expect(searchNodes(entries, 'research').map((result) => result.entry.label)).toEqual([
      'Research',
      'Über research',
    ]);
    expect(searchNodes(entries, 'search').map((result) => result.entry.label)).toEqual([
      'Search engine',
      'Über research',
      'Research',
    ]);
    expect(searchNodes(entries, '', 2)).toHaveLength(2);
  });

  it('finds words past the shortened display label', () => {
    const text = `${'Background notes '.repeat(12)}quarterly OKR review`;
    const entries = paletteEntries(
      new Map([[ROOT, { id: ROOT, parentId: null, position: 'V', text, style: {}, version: 1 }]]),
      new Map<string | null, readonly string[]>([[null, [ROOT]]]),
      ROOT,
      new Set(),
    );
    expect(entries[0]?.label).toHaveLength(160);
    expect(searchNodes(entries, 'quarterly okr').map((result) => result.entry.id)).toEqual([ROOT]);
  });

  it('highlights matches across accents', () => {
    expect(highlight('Über research', 'uber')).toEqual([
      { text: 'Über', match: true },
      { text: ' research', match: false },
    ]);
    expect(highlight('Plan', 'x')).toEqual([{ text: 'Plan', match: false }]);
    expect(highlight('Plan', ' ')).toEqual([{ text: 'Plan', match: false }]);
    expect(normalize('Ça Va')).toBe('ca va');
  });
});
