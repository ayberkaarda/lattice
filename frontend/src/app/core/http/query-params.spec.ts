import { toHttpParams } from './query-params';

describe('toHttpParams', () => {
  it('stringifies values and skips undefined keys', () => {
    const params = toHttpParams({
      ordering: '-name',
      page_size: 20,
      archived: false,
      cursor: undefined,
    });

    expect(params.toString()).toBe('ordering=-name&page_size=20&archived=false');
  });

  it('returns empty params by default', () => {
    expect(toHttpParams().keys()).toEqual([]);
  });
});
