import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';

import type { MapSummary } from '../../../../core/http/api-schema';
import { provideApiTesting, settle } from '../../../../core/testing/http-testing';
import { mapSummary } from '../../../map-editor/testing/editor-fixtures';
import { API, fail, page } from '../../testing/workspace-testing';
import { WorkspaceMaps } from './workspace-maps';

const LIST = `${API}/workspaces/research-lab/maps/`;

function map(id: string, title = id): MapSummary {
  return { ...mapSummary(), id, title };
}

function setup() {
  TestBed.configureTestingModule({ providers: [...provideApiTesting(), WorkspaceMaps] });
  return {
    maps: TestBed.inject(WorkspaceMaps),
    backend: TestBed.inject(HttpTestingController),
  };
}

function listCall(backend: HttpTestingController) {
  return backend.expectOne((request) => request.url === LIST);
}

describe('WorkspaceMaps', () => {
  it('loads active maps newest first and pages on', async () => {
    const { maps, backend } = setup();
    expect(maps.status()).toBe('idle');

    const loading = maps.load('research-lab');
    expect(maps.status()).toBe('loading');
    const first = listCall(backend);
    expect(first.request.params.get('archived')).toBe('false');
    expect(first.request.params.get('ordering')).toBe('-updated_at');
    first.flush(page([map('m1'), map('m2')], 'c2'));
    await loading;
    expect(maps.items().map((item) => item.id)).toEqual(['m1', 'm2']);
    expect(maps.hasMore()).toBe(true);
    expect(maps.isEmpty()).toBe(false);

    const more = maps.loadMore();
    void maps.loadMore();
    const second = listCall(backend);
    expect(second.request.params.get('cursor')).toBe('c2');
    second.flush(page([map('m2'), map('m3')]));
    await more;
    expect(maps.items().map((item) => item.id)).toEqual(['m1', 'm2', 'm3']);
    expect(maps.hasMore()).toBe(false);
    await maps.loadMore();
    backend.verify();
  });

  it('reports load errors and recovers on reload', async () => {
    const { maps, backend } = setup();
    await maps.reload();

    const loading = maps.load('research-lab');
    fail(listCall(backend), 'NOT_FOUND', 404);
    await loading;
    expect(maps.status()).toBe('error');
    expect(maps.error()?.reason).toBe('NOT_FOUND');

    const again = maps.reload();
    listCall(backend).flush(page([]));
    await again;
    expect(maps.isEmpty()).toBe(true);
  });

  it('keeps a failed next page separate and ignores answers for a replaced list', async () => {
    const { maps, backend } = setup();
    const loading = maps.load('research-lab');
    listCall(backend).flush(page([map('m1')], 'c1'));
    await loading;

    const more = maps.loadMore();
    fail(listCall(backend), 'INTERNAL_ERROR', 500);
    await settle();
    for (const retry of backend.match((request) => request.url === LIST)) {
      fail(retry, 'INTERNAL_ERROR', 500);
    }
    await settle();
    for (const retry of backend.match((request) => request.url === LIST)) {
      fail(retry, 'INTERNAL_ERROR', 500);
    }
    await more;
    expect(maps.moreError()).not.toBeNull();
    expect(maps.loadingMore()).toBe(false);

    const stale = maps.loadMore();
    const staleCall = listCall(backend);
    const fresh = maps.load('research-lab');
    staleCall.flush(page([map('old')]));
    await stale;
    const freshCall = listCall(backend);
    freshCall.flush(page([map('m9')]));
    await fresh;
    expect(maps.items().map((item) => item.id)).toEqual(['m9']);

    const replaced = maps.load('research-lab');
    const replacedCall = listCall(backend);
    const latest = maps.load('research-lab');
    fail(replacedCall, 'INVALID_PAYLOAD', 400);
    listCall(backend).flush(page([map('m10')]));
    await Promise.all([replaced, latest]);
    expect(maps.status()).toBe('ready');
  });

  it('archives and restores maps', async () => {
    const { maps, backend } = setup();
    const loading = maps.load('research-lab');
    listCall(backend).flush(page([map('m1'), map('m2')]));
    await loading;

    const archived = maps.archive(map('m1'));
    expect(maps.busy().has('m1')).toBe(true);
    expect(await maps.archive(map('m1'))).toBeNull();
    backend
      .expectOne(`${API}/maps/m1/archive/`)
      .flush({ ...map('m1'), archived_at: '2026-11-29T10:00:00Z' });
    expect(await archived).toBeNull();
    expect(maps.items().map((item) => item.id)).toEqual(['m2']);
    expect(maps.busy().size).toBe(0);

    const restored = maps.restore(map('m1'));
    backend.expectOne(`${API}/maps/m1/unarchive/`).flush(map('m1'));
    expect(await restored).toBeNull();
    expect(maps.items().map((item) => item.id)).toEqual(['m1', 'm2']);

    const refused = maps.archive(map('m2'));
    fail(backend.expectOne(`${API}/maps/m2/archive/`), 'FORBIDDEN', 403);
    expect((await refused)?.reason).toBe('FORBIDDEN');
    expect(maps.items()).toHaveLength(2);
  });

  it('loads the next page when archiving empties the loaded list (P5-W2-08)', async () => {
    const { maps, backend } = setup();
    const loading = maps.load('research-lab');
    listCall(backend).flush(page([map('m1')], 'c1'));
    await loading;

    const archived = maps.archive(map('m1'));
    backend.expectOne(`${API}/maps/m1/archive/`).flush(map('m1'));
    await archived;
    expect(maps.isEmpty()).toBe(false);
    const next = listCall(backend);
    expect(next.request.params.get('cursor')).toBe('c1');
    next.flush(page([map('m2')]));
    await settle();
    expect(maps.items().map((item) => item.id)).toEqual(['m2']);
  });
});
