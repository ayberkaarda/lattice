/** Number of hues in the categorical palette (`--color-cat-1` … `--color-cat-8`). */
export const CATEGORY_COUNT = 8;

/** One hue of the categorical palette, used for collaborators and node colours. */
export type Category = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

/** Ordered names of the palette hues, matching the token numbers. */
export const CATEGORY_NAMES: readonly string[] = [
  'clay',
  'ochre',
  'moss',
  'fern',
  'lagoon',
  'cobalt',
  'iris',
  'orchid',
];

/**
 * Maps a stable key (a user id, for example) to a palette hue, so the same collaborator keeps
 * the same colour on every client. Uses 32-bit FNV-1a, which spreads short ids well.
 */
export function categoryForKey(key: string): Category {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (((hash >>> 0) % CATEGORY_COUNT) + 1) as Category;
}

/** Narrows an arbitrary number to a palette hue, or returns null when it is out of range. */
export function toCategory(value: number): Category | null {
  return Number.isInteger(value) && value >= 1 && value <= CATEGORY_COUNT
    ? (value as Category)
    : null;
}
