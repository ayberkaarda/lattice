import {
  type SeededMap,
  type Session,
  addMember,
  createMap,
  createWorkspace,
  getSnapshot,
  registerVerified,
  submitPaced,
  uuidv7,
} from './api';
import { PASSWORD } from './env';
import type { Mailbox } from './mail';

/**
 * A large map for the frame-time measurement, seeded through the public operation API (one
 * `node.create` per node, as the editor would send them). The per-user operation bucket
 * (20 per second after a burst of 50 by default) would make one account take about 100 s for
 * 2 000 nodes, so several editors of the workspace seed in parallel, each inside its own limit.
 */

export interface LargeMap {
  owner: Session;
  seeders: Session[];
  slug: string;
  title: string;
  map: SeededMap;
  /** Live nodes including the root. */
  nodeCount: number;
}

/** Fan-out per level: root -> 8 -> 64 -> the rest spread over the 64 third-level parents. */
const FAN_OUT = [8, 8];

/** Short, varied texts so that wrapping and measuring behave as on a real map. */
function textFor(index: number): string {
  const words = ['Research', 'Plan', 'Review', 'Draft', 'Ship', 'Measure', 'Decide', 'Learn'];
  const word = words[index % words.length] ?? 'Topic';
  return index % 5 === 0
    ? `${word} item ${String(index)} with a longer note`
    : `${word} ${String(index)}`;
}

/**
 * Creates a workspace with one map of `total` nodes (the root included). Every level is sent
 * only after the previous one was accepted, so each parent exists before its children.
 */
export async function seedLargeMap(
  mailbox: Mailbox,
  address: (label: string) => string,
  total = 2_000,
  helpers = 5,
): Promise<LargeMap> {
  const stamp = Date.now().toString(36);
  const owner = await registerVerified(mailbox, {
    email: address('bench-owner'),
    name: 'Bench Owner',
    password: PASSWORD,
  });
  const slug = await createWorkspace(owner, `Bench ${stamp}`);
  const title = `Large map ${stamp}`;
  const map = await createMap(owner, slug, title);
  const seeders = [owner];
  for (let index = 0; index < helpers; index += 1) {
    const helper = await registerVerified(mailbox, {
      email: address(`bench-seeder-${String(index)}`),
      name: `Bench Seeder ${String(index)}`,
      password: PASSWORD,
    });
    await addMember(owner, slug, helper, mailbox, 'editor');
    seeders.push(helper);
  }

  // Plan the tree level by level.
  const levels: { id: string; parentId: string; text: string }[][] = [];
  let parents = [map.rootId];
  let created = 0;
  const remaining = (): number => total - 1 - created;
  for (const fan of [...FAN_OUT, Number.POSITIVE_INFINITY]) {
    const level: { id: string; parentId: string; text: string }[] = [];
    if (fan === Number.POSITIVE_INFINITY) {
      const count = remaining();
      for (let index = 0; index < count; index += 1) {
        const parentId = parents[index % parents.length] ?? map.rootId;
        level.push({ id: uuidv7(), parentId, text: textFor(created + index) });
      }
    } else {
      for (const parentId of parents) {
        for (let index = 0; index < fan && level.length < remaining(); index += 1) {
          level.push({ id: uuidv7(), parentId, text: textFor(created + level.length) });
        }
      }
    }
    created += level.length;
    levels.push(level);
    parents = level.map((node) => node.id);
  }

  for (const level of levels) {
    // Each seeder sends its share one request at a time; the shares run in parallel.
    await Promise.all(
      seeders.map(async (session, lane) => {
        for (let index = lane; index < level.length; index += seeders.length) {
          const node = level[index];
          if (node !== undefined) {
            await submitPaced(session, map.id, 'node.create', {
              node_id: node.id,
              parent_id: node.parentId,
              after_id: null,
              text: node.text,
              style: {},
            });
          }
        }
      }),
    );
  }

  const snapshot = await getSnapshot(owner, map.id);
  if (snapshot.nodes.length !== total) {
    throw new Error(`Seeded ${String(snapshot.nodes.length)} nodes, expected ${String(total)}`);
  }
  return { owner, seeders, slug, title, map, nodeCount: snapshot.nodes.length };
}
