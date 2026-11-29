import { type Category, categoryForKey } from '../../../shared/ui';
import type { RemoteCursor, RemoteMark } from '../canvas/map-canvas';
import type { PresenceVM } from '../model/map-model';

/** What the editor knows about a person: their name and picture, from the workspace members. */
export interface PersonInfo {
  readonly name: string;
  readonly avatarUrl: string | null;
}

/** One other person on the map; several tabs of the same user are merged. */
export interface Collaborator {
  readonly userId: string;
  readonly name: string;
  readonly avatarUrl: string | null;
  /** Palette hue derived from the user id, the same on every client. */
  readonly category: Category;
  /** Connection ids of this user's open tabs. */
  readonly connections: readonly string[];
  /** True when one of the tabs is editing a node's text. */
  readonly editing: boolean;
}

export const UNKNOWN_PERSON = $localize`:@@mapEditor.presence.unknown:Someone`;

function personOf(people: ReadonlyMap<string, PersonInfo>, userId: string): PersonInfo {
  return people.get(userId) ?? { name: UNKNOWN_PERSON, avatarUrl: null };
}

/**
 * Other people on the map, one entry per user, ordered by name (and user id for ties) so the
 * header does not reshuffle as presence updates arrive. `selfId` is left out: a second tab of
 * the signed-in user is not a collaborator.
 */
export function collaboratorsOf(
  presence: ReadonlyMap<string, PresenceVM>,
  people: ReadonlyMap<string, PersonInfo>,
  selfId: string | null,
): Collaborator[] {
  const byUser = new Map<string, { connections: string[]; editing: boolean }>();
  for (const entry of presence.values()) {
    if (entry.userId === selfId) {
      continue;
    }
    const current = byUser.get(entry.userId) ?? { connections: [], editing: false };
    current.connections.push(entry.connectionId);
    current.editing ||= entry.editing !== null;
    byUser.set(entry.userId, current);
  }
  return [...byUser.entries()]
    .map(([userId, info]) => {
      const person = personOf(people, userId);
      return {
        userId,
        name: person.name,
        avatarUrl: person.avatarUrl,
        category: categoryForKey(userId),
        connections: info.connections,
        editing: info.editing,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId));
}

/** Outlines for every node another connection has selected or is editing. */
export function remoteMarksOf(
  presence: ReadonlyMap<string, PresenceVM>,
  selfId: string | null,
): RemoteMark[] {
  const marks: RemoteMark[] = [];
  for (const entry of presence.values()) {
    if (entry.userId === selfId) {
      continue;
    }
    const category = categoryForKey(entry.userId);
    const ids = new Set(entry.selection);
    if (entry.editing !== null) {
      ids.add(entry.editing);
    }
    for (const nodeId of ids) {
      marks.push({ key: `${entry.connectionId}:${nodeId}`, nodeId, category });
    }
  }
  return marks;
}

/** Pointers of other connections that shared one. */
export function remoteCursorsOf(
  presence: ReadonlyMap<string, PresenceVM>,
  people: ReadonlyMap<string, PersonInfo>,
  selfId: string | null,
): RemoteCursor[] {
  const cursors: RemoteCursor[] = [];
  for (const entry of presence.values()) {
    if (entry.userId === selfId || entry.cursor === null) {
      continue;
    }
    cursors.push({
      id: entry.connectionId,
      name: personOf(people, entry.userId).name,
      category: categoryForKey(entry.userId),
      x: entry.cursor.x,
      y: entry.cursor.y,
    });
  }
  return cursors;
}
