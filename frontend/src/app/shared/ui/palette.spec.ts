import { uniqueId } from '../id';
import { CATEGORY_COUNT, CATEGORY_NAMES, categoryForKey, toCategory } from './palette';

describe('palette', () => {
  it('names every hue', () => {
    expect(CATEGORY_NAMES).toHaveLength(CATEGORY_COUNT);
  });

  it('maps keys to a stable hue in range', () => {
    const keys = Array.from({ length: 200 }, (_, index) => `user-${String(index)}`);
    const hues = keys.map((key) => categoryForKey(key));

    expect(hues.every((hue) => hue >= 1 && hue <= CATEGORY_COUNT)).toBe(true);
    expect(new Set(hues).size).toBe(CATEGORY_COUNT);
    expect(categoryForKey('user-7')).toBe(categoryForKey('user-7'));
    expect(categoryForKey('')).toBeGreaterThanOrEqual(1);
  });

  it('narrows numbers to hues', () => {
    expect(toCategory(1)).toBe(1);
    expect(toCategory(8)).toBe(8);
    expect(toCategory(0)).toBeNull();
    expect(toCategory(9)).toBeNull();
    expect(toCategory(2.5)).toBeNull();
  });
});

describe('uniqueId', () => {
  it('returns distinct ids with the given prefix', () => {
    const first = uniqueId('lt-test');
    const second = uniqueId('lt-test');

    expect(first).toMatch(/^lt-test-\d+$/u);
    expect(second).not.toBe(first);
  });
});
