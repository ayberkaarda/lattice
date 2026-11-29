import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { fireEvent, render, screen, within } from '@testing-library/angular';
import { Subject } from 'rxjs';

import { ApiError } from '../../../core/http/api-error';
import type { OperationPage } from '../../../core/http/api-schema';
import { NEWEST_BEFORE, OperationsApi } from '../../../core/http/operations-api';
import type { CanonicalOperation, HelloMessage } from '../../../core/ws/generated/messages';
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
  L1,
  L2,
  MAP_ID,
  ME,
  op,
  OTHER,
  ROOT,
  settingsOp,
  snapshot,
} from '../store/testing/store-fixtures';
import { ViewStateStore } from '../store/view-state.store';
import {
  affectedNodes,
  describeOperation,
  groupOperations,
  type HistoryLookup,
  knownRows,
  operationTime,
} from './history-model';
import { type HistoryHighlight, HistoryPanel, type HistoryPerson } from './history-panel';

const HELLO: HelloMessage = {
  type: 'hello',
  connection_id: 'conn-a',
  version: 5,
  role: 'editor',
  presence: [],
};

const NEW_NODE = '0192f1a0-0000-7000-8000-0000000000e1';

const OPS: CanonicalOperation[] = [
  op(
    5,
    'node.update_text',
    { node_id: A, text: 'Research plan', prev_version: 1 },
    { version: 2 },
    { created_at: '2026-11-29T10:16:05.250000Z' },
  ),
  op(
    4,
    'node.create',
    { node_id: C, parent_id: A, after_id: null, text: 'Interviews', style: {} },
    {
      node: { id: C, parent_id: A, position: 'V', text: 'Interviews', style: {}, version: 1 },
      rebalanced: [],
    },
    { created_at: '2026-11-29T10:15:30.000000Z' },
  ),
  op(
    3,
    'link.create',
    { link_id: L1, source_id: B, target_id: C, label: null },
    { link: { id: L1, source_id: B, target_id: C, label: null, version: 1 } },
    { actor_id: ME, created_at: '2026-11-29T10:15:20.000000Z' },
  ),
  op(
    2,
    'node.delete',
    { node_id: D, base_seq: 1 },
    { node_ids: [D, NEW_NODE], link_ids: [] },
    { actor_id: ME, created_at: '2026-11-29T10:15:10.000000Z' },
  ),
  op(
    1,
    'map.update_settings',
    { settings_patch: { layout: 'radial' } },
    { settings: { layout: 'radial' } },
    { undo_of_seq: 0 },
  ),
];

class FakeOperationsApi {
  readonly calls: {
    before: number;
    pageSize: number | undefined;
    answer: Subject<OperationPage>;
  }[] = [];

  history(_mapId: string, before: number, pageSize?: number): Subject<OperationPage> {
    const answer = new Subject<OperationPage>();
    this.calls.push({ before, pageSize, answer });
    return answer;
  }

  respond(index: number, page: OperationPage | Error): void {
    const call = this.calls[index];
    if (call === undefined) throw new Error(`no call ${String(index)}`);
    if (page instanceof Error) {
      call.answer.error(page);
    } else {
      call.answer.next(page);
      call.answer.complete();
    }
  }
}

@Component({
  imports: [HistoryPanel],
  template: `<app-map-history
    [people]="people"
    [selfId]="selfId"
    [refreshDelay]="0"
    [pageSize]="5"
    [closable]="closable()"
    (highlight)="highlights.push($event)"
    (closed)="closes = closes + 1"
  />`,
})
class Host {
  readonly people = new Map<string, HistoryPerson>([[OTHER, { name: 'Ayşe Demir' }]]);
  readonly selfId = ME;
  readonly closable = signal(false);
  readonly highlights: (HistoryHighlight | null)[] = [];
  closes = 0;
}

beforeEach(() => {
  vi.useRealTimers();
});

async function setup(options: { open?: boolean } = {}) {
  const transport = new FakeTransport();
  const data = new FakeDataSource();
  const api = new FakeOperationsApi();
  const view = await render(Host, {
    providers: [
      MapStore,
      ViewStateStore,
      { provide: OperationsApi, useValue: api },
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
    data.snapshots[0]?.resolve(snapshot(5));
    data.collapsedCalls[0]?.resolve([]);
    await flush();
  }
  const stable = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve));
    await flush();
    await view.fixture.whenStable();
  };
  await stable();
  return { ...view, store, api, transport, stable, host: view.fixture.componentInstance };
}

function entry(name: string | RegExp): HTMLElement {
  return screen.getByRole('button', { name });
}

describe('HistoryPanel', () => {
  it('loads the newest page and groups it by person', async () => {
    const { api, stable } = await setup();
    expect(api.calls.map((call) => [call.before, call.pageSize])).toEqual([[NEWEST_BEFORE, 5]]);
    expect(screen.getByText('Loading history…')).toBeTruthy();

    api.respond(0, { next: null, results: OPS });
    await stable();

    expect(
      within(screen.getByRole('list', { name: 'History' })).getAllByRole('button'),
    ).toHaveLength(5);
    const names = Array.from(document.querySelectorAll('.who .name')).map((el) => el.textContent);
    // The other person's two changes fall in different minutes, so they are two groups.
    expect(names).toEqual(['Ayşe Demir', 'Ayşe Demir', 'You', 'Ayşe Demir']);
    expect(entry('Changed text to “Research plan”')).toBeTruthy();
    expect(entry('Added “Interviews”')).toBeTruthy();
    expect(entry('Linked “B” to “C”')).toBeTruthy();
    expect(entry('Deleted a node and 1 more')).toBeTruthy();
    expect(entry(/Switched to the radial layout/).textContent).toContain('Undo');
    // Every group shows the commit time of its newest change.
    const times = Array.from(document.querySelectorAll('time'));
    expect(times.map((time) => time.getAttribute('datetime'))).toEqual([
      '2026-11-29T10:16:05.250Z',
      '2026-11-29T10:15:30.000Z',
      '2026-11-29T10:15:20.000Z',
      '2026-11-29T10:00:00.000Z',
    ]);
    expect(screen.queryByRole('button', { name: 'Show older changes' })).toBeNull();
  });

  it('highlights the nodes of a picked change and clears on a second pick or Escape', async () => {
    const { api, stable, host } = await setup();
    api.respond(0, { next: null, results: OPS });
    await stable();

    fireEvent.click(entry('Linked “B” to “C”'));
    await stable();
    expect(host.highlights.at(-1)?.seq).toBe(3);
    expect([...(host.highlights.at(-1)?.nodeIds ?? [])]).toEqual([B, C]);
    expect(entry('Linked “B” to “C”').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('2 nodes highlighted on the map.')).toBeTruthy();

    fireEvent.click(entry('Linked “B” to “C”'));
    await stable();
    expect(host.highlights.at(-1)).toBeNull();

    fireEvent.click(entry('Changed text to “Research plan”'));
    await stable();
    expect(screen.getByText('1 node highlighted on the map.')).toBeTruthy();
    fireEvent.keyDown(entry('Changed text to “Research plan”'), { key: 'Escape' });
    await stable();
    expect(host.highlights.at(-1)).toBeNull();
    expect(entry('Changed text to “Research plan”').getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(entry('Deleted a node and 1 more'));
    await stable();
    expect(host.highlights.at(-1)?.nodeIds.size).toBe(0);
    expect(screen.getByText('The nodes of this change are no longer on the map.')).toBeTruthy();
  });

  it('pages back with the cursor from the next link', async () => {
    const { api, stable } = await setup();
    api.respond(0, {
      next: `/api/v1/maps/${MAP_ID}/operations/?before=3&page_size=5`,
      results: OPS.slice(0, 2),
    });
    await stable();

    fireEvent.click(screen.getByRole('button', { name: 'Show older changes' }));
    await stable();
    expect(api.calls[1]?.before).toBe(3);
    api.respond(1, { next: null, results: OPS.slice(1) });
    await stable();

    expect(screen.getAllByRole('button', { name: /“Interviews”/ })).toHaveLength(1);
    expect(entry(/Switched to the radial layout/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show older changes' })).toBeNull();
  });

  it('shows a failed load and tries again', async () => {
    const { api, stable } = await setup();
    api.respond(
      0,
      new ApiError({ status: 503, reason: 'SERVICE_UNAVAILABLE', title: 'x', detail: 'x' }),
    );
    await stable();

    expect(screen.getByRole('alert').textContent).toContain('History could not be loaded.');
    expect(screen.getByRole('alert').textContent).toContain('temporarily unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await stable();
    api.respond(1, { next: null, results: [] });
    await stable();

    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(/No changes yet/)).toBeTruthy();
  });

  it('adds changes that arrive while it is open', async () => {
    const { api, transport, stable } = await setup();
    api.respond(0, { next: null, results: OPS });
    await stable();

    transport.emit({ type: 'op.broadcast', ...settingsOp(6, { actor_id: ME }) } as never);
    await stable();
    await stable();
    expect(api.calls[1]?.before).toBe(NEWEST_BEFORE);
    api.respond(1, { next: null, results: [settingsOp(6, { actor_id: ME }), ...OPS] });
    await stable();

    const first = document.querySelector('.group');
    expect(first?.querySelector('.name')?.textContent).toBe('You');
    expect(first?.textContent).toContain('Changed the map theme');
    // A change seen live shows its commit time like any other.
    expect(first?.querySelector('time')?.getAttribute('datetime')).toBe('2026-11-29T10:00:00.000Z');
  });

  it('replaces the list when more changes arrived than one page holds', async () => {
    const { api, transport, stable } = await setup();
    api.respond(0, { next: null, results: OPS });
    await stable();

    transport.emit({ type: 'op.broadcast', ...settingsOp(6) } as never);
    await stable();
    await stable();
    api.respond(1, {
      next: `/api/v1/maps/${MAP_ID}/operations/?before=6`,
      results: [settingsOp(9), settingsOp(8), settingsOp(7), settingsOp(6)],
    });
    await stable();

    expect(screen.getAllByRole('button', { name: /Changed the map theme/ })).toHaveLength(4);
    expect(screen.getByRole('button', { name: 'Show older changes' })).toBeTruthy();
  });

  it('keeps one entry per change, newest first, when refreshes overlap', async () => {
    const { api, stable, debugElement } = await setup();
    api.respond(0, { next: null, results: OPS });
    await stable();
    const panel = debugElement.query(By.directive(HistoryPanel)).componentInstance as HistoryPanel;

    // Two refreshes start before either answers; the later request is answered first.
    const first = panel.refresh();
    const second = panel.refresh();
    const pages = [
      [settingsOp(8), settingsOp(7), settingsOp(6), ...OPS],
      [settingsOp(7), settingsOp(6), ...OPS],
    ];
    const answered = new Set([0]);
    for (let round = 0; round < 4 && pages.length > 0; round += 1) {
      const pending = api.calls
        .map((_call, index) => index)
        .filter((index) => !answered.has(index))
        .reverse();
      for (const index of pending) {
        const results = pages.shift();
        if (results === undefined) break;
        answered.add(index);
        api.respond(index, { next: null, results });
        await stable();
      }
    }
    await Promise.all([first, second]);
    await stable();

    const seqs = Array.from(document.querySelectorAll<HTMLElement>('.entry')).map((button) =>
      Number(button.dataset['seq']),
    );
    expect(seqs).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
  });

  it('waits for an open map and offers a close button when asked', async () => {
    const { api, host, fixture } = await setup({ open: false });
    expect(api.calls).toHaveLength(0);
    host.closable.set(true);
    fixture.detectChanges();
    fireEvent.click(screen.getByRole('button', { name: 'Close history' }));
    expect(host.closes).toBe(1);
  });
});

describe('history model', () => {
  const lookup: HistoryLookup = {
    nodeText: (id) => ({ [ROOT]: 'Root', [A]: 'A' })[id],
    linkEnds: (id) => (id === L1 ? { sourceId: A, targetId: ROOT } : undefined),
  };

  it('reads the commit time from created_at', () => {
    const [latest, created] = OPS;
    expect(latest && operationTime(latest)).toBe(Date.UTC(2026, 10, 29, 10, 16, 5, 250));
    expect(created && operationTime(created)).toBe(Date.UTC(2026, 10, 29, 10, 15, 30));
  });

  it('describes and resolves every kind', () => {
    const cases: [CanonicalOperation, string, string[]][] = [
      [
        op(
          1,
          'node.update_style',
          { node_id: A, style_patch: { color: '#aa3f2b' } },
          { style: { color: '#aa3f2b' }, version: 2 },
        ),
        'Restyled “A”',
        [A],
      ],
      [
        op(
          1,
          'node.move',
          { node_id: A, parent_id: ROOT, after_id: null },
          { position: 'V', rebalanced: [], version: 2 },
        ),
        'Moved “A” under “Root”',
        [A],
      ],
      [
        op(1, 'node.delete', { node_id: B, base_seq: 0 }, { node_ids: [], link_ids: [] }),
        'Deleted a node',
        [B],
      ],
      [
        op(
          1,
          'node.restore',
          { node_id: B, deleted_by_seq: 1 },
          {
            nodes: [{ id: B, parent_id: ROOT, position: 'V', text: 'Back', style: {}, version: 3 }],
            links: [],
            rebalanced: [],
            skipped_links: [],
          },
        ),
        'Restored “Back”',
        [B],
      ],
      [
        op(
          1,
          'node.restore',
          { node_id: A, deleted_by_seq: 1 },
          { nodes: [], links: [], rebalanced: [], skipped_links: [] },
        ),
        'Restored “A”',
        [A],
      ],
      [
        op(1, 'link.update', { link_id: L1, label: ' depends ', prev_version: 1 }, { version: 2 }),
        'Labelled a link “depends”',
        [A, ROOT],
      ],
      [
        op(1, 'link.update', { link_id: L2, label: null, prev_version: 1 }, { version: 2 }),
        'Removed a link label',
        [],
      ],
      [op(1, 'link.delete', { link_id: L1 }, {}), 'Removed a link', [A, ROOT]],
      [
        op(
          1,
          'link.restore',
          { link_id: L1, deleted_by_seq: 1 },
          { link: { id: L1, source_id: B, target_id: C, label: null, version: 2 } },
        ),
        'Restored a link',
        [B, C],
      ],
      [
        op(
          1,
          'map.update_settings',
          { settings_patch: { layout: 'horizontal' } },
          { settings: {} },
        ),
        'Switched to the tree layout',
        [],
      ],
      [
        op(1, 'map.update_settings', { settings_patch: {} }, { settings: {} }),
        'Changed map settings',
        [],
      ],
    ];
    for (const [operation, text, nodes] of cases) {
      expect(describeOperation(operation, lookup)).toBe(text);
      expect(affectedNodes(operation, lookup)).toEqual(nodes);
    }
  });

  it('splits runs by actor and by minute', () => {
    const times: [number, string][] = [
      [6, '2026-11-29T10:12:00.000000Z'],
      [5, '2026-11-29T10:10:59.999999Z'],
      [4, '2026-11-29T10:10:05.000000Z'],
      [3, '2026-11-29T10:10:00.000000Z'],
      [2, '2026-11-29T10:09:59.999999Z'],
      [1, '2026-11-29T10:09:30.000000Z'],
    ];
    const ops = times.map(([seq, createdAt]) =>
      settingsOp(seq, { actor_id: seq === 1 ? ME : OTHER, created_at: createdAt }),
    );
    const groups = groupOperations(ops);
    expect(groups.map((group) => group.operations.map((operation) => operation.seq))).toEqual([
      [6],
      [5, 4, 3],
      [2],
      [1],
    ]);
    expect(groups[1]?.time).toBe(Date.UTC(2026, 10, 29, 10, 10, 59, 999));
  });

  it('remembers texts and link ends from loaded operations', () => {
    const known = knownRows([
      op(3, 'node.update_text', { node_id: A, text: 'Newer', prev_version: 1 }, { version: 2 }),
      ...OPS.slice(1),
      op(
        0,
        'node.create',
        { node_id: A, parent_id: ROOT, after_id: null, text: 'Older', style: {} },
        {
          node: { id: A, parent_id: ROOT, position: 'V', text: 'Older', style: {}, version: 1 },
          rebalanced: [],
        },
      ),
      op(
        0,
        'node.restore',
        { node_id: D, deleted_by_seq: 1 },
        {
          nodes: [{ id: D, parent_id: ROOT, position: 'V', text: 'Dee', style: {}, version: 1 }],
          links: [{ id: L2, source_id: D, target_id: A, label: null, version: 1 }],
          rebalanced: [],
          skipped_links: [],
        },
      ),
      op(
        0,
        'link.restore',
        { link_id: L2, deleted_by_seq: 1 },
        { link: { id: L2, source_id: D, target_id: B, label: null, version: 1 } },
      ),
    ]);
    expect(known.texts.get(A)).toBe('Newer');
    expect(known.texts.get(D)).toBe('Dee');
    expect(known.links.get(L1)).toEqual({ sourceId: B, targetId: C });
    expect(known.links.has(L2)).toBe(true);
  });
});
