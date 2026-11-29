import { TestBed } from '@angular/core/testing';

import { VIEW_STATE_DATA_SOURCE } from './ports';
import { A, apiError, B, FakeDataSource, flush, MAP_ID } from './testing/store-fixtures';
import { ViewStateStore } from './view-state.store';

function setup() {
  const data = new FakeDataSource();
  TestBed.configureTestingModule({
    providers: [ViewStateStore, { provide: VIEW_STATE_DATA_SOURCE, useValue: data }],
  });
  return { store: TestBed.inject(ViewStateStore), data };
}

async function loaded(ids: readonly string[] = []) {
  const context = setup();
  const done = context.store.load(MAP_ID);
  context.data.collapsedCalls[0]?.resolve(ids);
  await done;
  return context;
}

describe('ViewStateStore', () => {
  it('loads the collapsed set of a map', async () => {
    const { store } = await loaded([A]);
    expect(store.status()).toBe('ready');
    expect(store.mapId()).toBe(MAP_ID);
    expect(store.isCollapsed(A)).toBe(true);
    expect(store.isCollapsed(B)).toBe(false);
  });

  it('reports a failed load', async () => {
    const { store, data } = setup();
    const done = store.load(MAP_ID);
    data.collapsedCalls[0]?.reject(apiError('NOT_FOUND'));
    await done;
    expect(store.status()).toBe('error');
    expect(store.error()).toMatchObject({ reason: 'NOT_FOUND' });
  });

  it('ignores the answer of a superseded load', async () => {
    const { store, data } = setup();
    const first = store.load(MAP_ID);
    const second = store.load('other-map');
    data.collapsedCalls[0]?.resolve([A]);
    data.collapsedCalls[1]?.reject(apiError('NOT_FOUND'));
    data.collapsedCalls[0]?.reject(apiError('NOT_FOUND'));
    await Promise.all([first, second]);
    expect(store.mapId()).toBe('other-map');
    expect(store.isCollapsed(A)).toBe(false);

    const third = store.load(MAP_ID);
    store.reset();
    data.collapsedCalls[2]?.reject(apiError('NOT_FOUND'));
    await third;
    expect(store.status()).toBe('idle');
  });

  it('keeps toggles made while loading', async () => {
    const { store, data } = setup();
    const done = store.load(MAP_ID);
    void store.toggle(B);
    data.collapsedCalls[0]?.resolve([A]);
    await done;
    expect([...store.collapsed()].sort()).toEqual([A, B].sort());
  });

  it('toggles optimistically and writes PUT/DELETE through the port', async () => {
    const { store, data } = await loaded();
    const collapsing = store.toggle(A);
    expect(store.isCollapsed(A)).toBe(true);
    expect(data.writes[0]).toMatchObject({ nodeId: A, collapsed: true });
    data.writes[0]?.answer.resolve(undefined);
    expect(await collapsing).toBeNull();

    const expanding = store.setCollapsed(A, false);
    expect(store.isCollapsed(A)).toBe(false);
    data.writes[1]?.answer.resolve(undefined);
    expect(await expanding).toBeNull();
  });

  it('does not write when the flag already has the requested value', async () => {
    const { store, data } = await loaded([A]);
    expect(await store.setCollapsed(A, true)).toBeNull();
    expect(data.writes).toHaveLength(0);
  });

  it('rolls back a failed write', async () => {
    const { store, data } = await loaded();
    const collapsing = store.toggle(A);
    data.writes[0]?.answer.reject(apiError('SERVICE_UNAVAILABLE'));
    expect(await collapsing).toMatchObject({ reason: 'SERVICE_UNAVAILABLE' });
    expect(store.isCollapsed(A)).toBe(false);
  });

  it('P5-W1-05 sends one write per node at a time and coalesces to the latest value', async () => {
    const { store, data } = await loaded();
    const first = store.toggle(A);
    const second = store.toggle(A);
    const third = store.toggle(A);
    expect(data.writes).toHaveLength(1);
    data.writes[0]?.answer.resolve(undefined);
    await flush();
    // The desired value (collapsed) equals the confirmed one: nothing more to send.
    expect(data.writes).toHaveLength(1);
    expect(await Promise.all([first, second, third])).toEqual([null, null, null]);
    expect(store.isCollapsed(A)).toBe(true);
  });

  it('P5-W1-05 sends the expand only after the collapse was confirmed', async () => {
    const { store, data } = await loaded();
    void store.toggle(A);
    const expand = store.toggle(A);
    void store.toggle(B);
    expect(data.writes.map((write) => [write.nodeId, write.collapsed])).toEqual([
      [A, true],
      [B, true],
    ]);
    data.writes[0]?.answer.resolve(undefined);
    await flush();
    expect(data.writes[2]).toMatchObject({ nodeId: A, collapsed: false });
    data.writes[2]?.answer.resolve(undefined);
    expect(await expand).toBeNull();
    expect(store.isCollapsed(A)).toBe(false);
  });

  it('P5-W1-05 rolls back to the confirmed value when a later write fails', async () => {
    const { store, data } = await loaded();
    void store.toggle(A);
    data.writes[0]?.answer.resolve(undefined);
    await flush();
    const expand = store.toggle(A);
    const collapse = store.toggle(A);
    const expandAgain = store.toggle(A);
    data.writes[1]?.answer.reject(apiError('SERVICE_UNAVAILABLE'));
    expect(await expand).toMatchObject({ reason: 'SERVICE_UNAVAILABLE' });
    await Promise.all([collapse, expandAgain]);
    // The server still has the confirmed collapse.
    expect(store.isCollapsed(A)).toBe(true);
    expect(data.writes).toHaveLength(2);
  });

  it('P5-W1-10 lets toggles made while loading override the loaded answer', async () => {
    const { store, data } = setup();
    const done = store.load(MAP_ID);
    void store.toggle(A);
    data.writes[0]?.answer.resolve(undefined);
    await flush();
    void store.toggle(A);
    data.writes[1]?.answer.resolve(undefined);
    await flush();
    // The GET was read before the writes: it still lists A.
    data.collapsedCalls[0]?.resolve([A, B]);
    await done;
    expect(store.isCollapsed(A)).toBe(false);
    expect(store.isCollapsed(B)).toBe(true);
    // The confirmed state is now known: collapsing A again writes it.
    void store.toggle(A);
    expect(data.writes[2]).toMatchObject({ nodeId: A, collapsed: true });
  });

  it('does not touch another map after the editor switched', async () => {
    const { store, data } = await loaded();
    const write = store.toggle(A);
    const next = store.load('other-map');
    data.writes[0]?.answer.reject(apiError('SERVICE_UNAVAILABLE'));
    await write;
    data.collapsedCalls[1]?.resolve([]);
    await next;
    await flush();
    expect(store.isCollapsed(A)).toBe(false);
  });

  it('ignores toggles with no open map', async () => {
    const { store, data } = setup();
    expect(await store.toggle(A)).toBeNull();
    expect(data.writes).toHaveLength(0);
  });
});
