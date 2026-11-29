import { Component } from '@angular/core';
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
import { MapOutline } from './map-outline';
import { nodeLabel, outlineEntries } from './outline-model';

const HELLO: HelloMessage = {
  type: 'hello',
  connection_id: 'conn-a',
  version: 5,
  role: 'editor',
  presence: [],
};

@Component({
  imports: [MapOutline],
  template: `<app-map-outline (activate)="activated.push($event)" />
    <button type="button">Elsewhere</button>`,
})
class Host {
  readonly activated: string[] = [];
}

beforeEach(() => {
  vi.useRealTimers();
});

async function setup(options: { collapsed?: string[]; open?: boolean } = {}) {
  const transport = new FakeTransport();
  const data = new FakeDataSource();
  const view = await render(Host, {
    providers: [
      MapStore,
      ViewStateStore,
      { provide: MAP_TRANSPORT, useValue: transport },
      { provide: MAP_DATA_SOURCE, useValue: data },
      { provide: VIEW_STATE_DATA_SOURCE, useValue: data },
      { provide: MAP_SCHEDULER, useValue: new FakeScheduler() },
    ],
  });
  const store = TestBed.inject(MapStore);
  if (options.open !== false) {
    store.open(MAP_ID, { clientId: CLIENT });
    transport.emit(HELLO);
    data.snapshots[0]?.resolve(
      snapshot(5, {
        nodes: [
          node(ROOT, null, 'V', { text: 'Product plan' }),
          node(A, ROOT, 'H', { text: 'Research' }),
          node(B, ROOT, 'V', { text: '' }),
          node(C, A, 'V', { text: 'Interviews' }),
        ],
      }),
    );
    data.collapsedCalls[0]?.resolve(options.collapsed ?? []);
    await flush();
  }
  const stable = async (): Promise<void> => {
    await flush();
    await view.fixture.whenStable();
  };
  await stable();
  return { ...view, store, data, stable, host: view.fixture.componentInstance };
}

function item(name: string): HTMLElement {
  return screen.getByRole('treeitem', { name });
}

describe('MapOutline', () => {
  it('mirrors the visible tree with levels, positions and collapsed branches', async () => {
    await setup({ collapsed: [A] });

    const tree = screen.getByRole('tree', { name: 'Map outline' });
    expect(tree.getAttribute('aria-describedby')).toBe('lt-outline-help');
    expect(tree.getAttribute('aria-multiselectable')).toBe('true');
    const root = item('Product plan');
    expect(root.getAttribute('aria-level')).toBe('1');
    expect(root.getAttribute('aria-expanded')).toBe('true');
    expect(item('Research').getAttribute('aria-expanded')).toBe('false');
    expect(item('Research').getAttribute('aria-level')).toBe('2');
    expect(item('Research').getAttribute('aria-posinset')).toBe('1');
    expect(item('Untitled node').getAttribute('aria-setsize')).toBe('2');
    expect(item('Untitled node').hasAttribute('aria-expanded')).toBe(false);
    expect(screen.queryByRole('treeitem', { name: 'Interviews' })).toBeNull();
    // One tab stop: the first item.
    expect(root.getAttribute('tabindex')).toBe('0');
    expect(item('Research').getAttribute('tabindex')).toBe('-1');
  });

  it('selects the node under focus and opens and closes branches through view state', async () => {
    const { store, data, stable } = await setup({ collapsed: [A] });

    item('Product plan').focus();
    fireEvent.keyDown(item('Product plan'), { key: 'ArrowDown' });
    await stable();
    expect(document.activeElement).toBe(item('Research'));
    expect(store.selectedIds()).toEqual([A]);
    expect(item('Research').getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(item('Research'), { key: 'ArrowRight' });
    await stable();
    expect(data.writes.map((write) => [write.nodeId, write.collapsed])).toEqual([[A, false]]);
    expect(item('Research').getAttribute('aria-expanded')).toBe('true');
    expect(item('Interviews').getAttribute('aria-level')).toBe('3');
    data.writes[0]?.answer.resolve(undefined);
    await stable();

    fireEvent.keyDown(item('Research'), { key: 'ArrowLeft' });
    await stable();
    expect(data.writes.map((write) => [write.nodeId, write.collapsed])).toEqual([
      [A, false],
      [A, true],
    ]);
    expect(item('Research').getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('treeitem', { name: 'Interviews' })).toBeNull();
  });

  it('follows a selection made on the canvas without taking focus', async () => {
    const { store, stable } = await setup();
    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
    elsewhere.focus();

    store.select([B]);
    await stable();

    expect(item('Untitled node').getAttribute('aria-selected')).toBe('true');
    expect(item('Untitled node').getAttribute('tabindex')).toBe('0');
    expect(item('Product plan').getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(elsewhere);
  });

  it('activates a node with Enter or a double click', async () => {
    const { host, stable } = await setup();

    item('Research').focus();
    fireEvent.keyDown(item('Research'), { key: 'Enter' });
    fireEvent.keyDown(item('Research'), { key: 'Enter', ctrlKey: true });
    fireEvent.dblClick(item('Interviews'));
    await stable();

    expect(host.activated).toEqual([A, C]);
  });

  it('selects on click without folding, and folds from the chevron', async () => {
    const { store, data, stable } = await setup();

    fireEvent.click(item('Research').querySelector('.label') ?? document.body);
    await stable();
    expect(store.selectedIds()).toEqual([A]);
    expect(data.writes).toEqual([]);

    fireEvent.click(item('Research').querySelector('.twisty') ?? document.body);
    await stable();
    expect(data.writes.map((write) => [write.nodeId, write.collapsed])).toEqual([[A, true]]);
    expect(item('Research').getAttribute('aria-expanded')).toBe('false');
    expect(item('Research').querySelector('.count')?.textContent).toBe('1');
  });

  it('says so while the map is loading', async () => {
    await setup({ open: false });
    expect(screen.queryByRole('tree')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('The map is loading.');
  });
});

describe('outline model', () => {
  it('labels nodes on one line and names empty ones', () => {
    expect(nodeLabel('  Two\nlines ')).toBe('Two lines');
    expect(nodeLabel('')).toBe('Untitled node');
    expect(nodeLabel(undefined)).toBe('Untitled node');
    expect(nodeLabel('x'.repeat(400))).toHaveLength(160);
  });

  it('skips hidden branches and unknown ids', () => {
    const nodes = new Map([
      [ROOT, { id: ROOT, parentId: null, position: 'V', text: 'R', style: {}, version: 1 }],
      [A, { id: A, parentId: ROOT, position: 'V', text: 'A', style: {}, version: 1 }],
    ]);
    const index = new Map<string | null, readonly string[]>([
      [null, [ROOT]],
      [ROOT, [A, 'missing']],
      [A, [C]],
    ]);
    const entries = outlineEntries(nodes, index, ROOT, new Set([A]));
    expect([...entries.keys()]).toEqual([ROOT, A]);
    expect(entries.get(A)?.collapsed).toBe(true);
    expect(outlineEntries(nodes, index, null, new Set()).size).toBe(0);
  });
});
