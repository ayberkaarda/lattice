import { Subject, of, throwError } from 'rxjs';

import { ApiError } from './api-error';
import { type KeysetPage, createKeysetPager, cursorFromLink } from './keyset';

const page = (results: number[], next: string | null): KeysetPage<number> => ({
  next,
  previous: null,
  results,
});

describe('cursorFromLink', () => {
  it('extracts the cursor from absolute and relative links', () => {
    expect(cursorFromLink('https://api.example/api/v1/workspaces/?cursor=abc%3D&page_size=2')).toBe(
      'abc=',
    );
    expect(cursorFromLink('/api/v1/workspaces/?cursor=xyz')).toBe('xyz');
  });

  it('returns null without a link or a cursor', () => {
    expect(cursorFromLink(null)).toBeNull();
    expect(cursorFromLink('')).toBeNull();
    expect(cursorFromLink('/api/v1/workspaces/?page_size=2')).toBeNull();
    expect(cursorFromLink('http://[broken')).toBeNull();
  });
});

describe('createKeysetPager', () => {
  it('loads pages in order using the cursor of the previous page', async () => {
    const cursors: (string | null)[] = [];
    const pages = new Map<string | null, KeysetPage<number>>([
      [null, page([1, 2], '/api/v1/x/?cursor=c2')],
      ['c2', page([3], null)],
    ]);
    const pager = createKeysetPager((cursor) => {
      cursors.push(cursor);
      return of(pages.get(cursor) ?? page([], null));
    });

    expect(pager.hasMore()).toBe(true);
    await pager.loadMore();
    expect(pager.items()).toEqual([1, 2]);
    expect(pager.hasMore()).toBe(true);

    await pager.loadMore();
    expect(pager.items()).toEqual([1, 2, 3]);
    expect(pager.hasMore()).toBe(false);

    await pager.loadMore();
    expect(cursors).toEqual([null, 'c2']);
    expect(pager.loading()).toBe(false);
  });

  it('ignores loadMore while a page is loading', async () => {
    const response = new Subject<KeysetPage<number>>();
    const fetchPage = vi.fn(() => response);
    const pager = createKeysetPager(fetchPage);

    const first = pager.loadMore();
    expect(pager.loading()).toBe(true);
    await pager.loadMore();
    response.next(page([1], null));
    await first;

    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(pager.items()).toEqual([1]);
  });

  it('exposes a failure as ApiError and can try again', async () => {
    let fail = true;
    const pager = createKeysetPager(() =>
      fail
        ? throwError(
            () =>
              new ApiError({ status: 503, reason: 'SERVICE_UNAVAILABLE', title: 'x', detail: '' }),
          )
        : of(page([7], null)),
    );

    await pager.loadMore();
    expect(pager.error()?.reason).toBe('SERVICE_UNAVAILABLE');
    expect(pager.loading()).toBe(false);

    fail = false;
    await pager.loadMore();
    expect(pager.error()).toBeNull();
    expect(pager.items()).toEqual([7]);
  });

  it('reload starts over and drops a response that arrives late', async () => {
    const stale = new Subject<KeysetPage<number>>();
    let calls = 0;
    const pager = createKeysetPager(() => {
      calls += 1;
      return calls === 1 ? stale : of(page([10], null));
    });

    const first = pager.loadMore();
    await pager.reload();
    stale.next(page([1, 2], '/x/?cursor=next'));
    await first;

    expect(pager.items()).toEqual([10]);
    expect(pager.hasMore()).toBe(false);
  });

  it('drops a late failure after reload', async () => {
    const stale = new Subject<KeysetPage<number>>();
    let calls = 0;
    const pager = createKeysetPager(() => {
      calls += 1;
      return calls === 1 ? stale : of(page([10], null));
    });

    const first = pager.loadMore();
    await pager.reload();
    stale.error(new Error('late'));
    await first;

    expect(pager.error()).toBeNull();
    expect(pager.items()).toEqual([10]);
  });
});
