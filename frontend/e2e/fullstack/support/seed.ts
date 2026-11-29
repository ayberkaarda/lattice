import {
  type Outline,
  type SeededMap,
  type Session,
  addMember,
  createMap,
  createWorkspace,
  registerVerified,
  seedOutline,
} from './api';
import { PASSWORD } from './env';
import type { Mailbox } from './mail';

/** The map most editor tests start from: two branches with children and one leaf. */
export const SAMPLE_OUTLINE: Outline = {
  Research: { Interviews: null, Surveys: null, Analytics: null },
  Design: { Wireframes: null, Prototype: { 'Usability test': null } },
  Launch: null,
};

export interface SharedMap {
  owner: Session;
  editor: Session;
  slug: string;
  title: string;
  map: SeededMap;
  /** The id of a seeded node by its text ("root" for the root); throws for an unknown text. */
  id: (text: string) => string;
}

/**
 * Two verified accounts in one workspace (an owner and an editor) and a seeded map, all set up
 * through the REST API of the test stack. The map title (and so the root text) is unique unless
 * `mapTitle` fixes it, as a visual comparison needs.
 */
export async function sharedMap(
  mailbox: Mailbox,
  address: (label: string) => string,
  outline: Outline = SAMPLE_OUTLINE,
  mapTitle?: string,
): Promise<SharedMap> {
  const stamp = Date.now().toString(36);
  const owner = await registerVerified(mailbox, {
    email: address('olive'),
    name: 'Olive Owner',
    password: PASSWORD,
  });
  const editor = await registerVerified(mailbox, {
    email: address('eddie'),
    name: 'Eddie Editor',
    password: PASSWORD,
  });
  const slug = await createWorkspace(owner, `Editor ${stamp}`);
  await addMember(owner, slug, editor, mailbox, 'editor');
  const title = mapTitle ?? `Roadmap ${stamp}`;
  const map = await createMap(owner, slug, title);
  const ids = await seedOutline(owner, map.id, map.rootId, outline);
  ids['root'] = map.rootId;
  const id = (text: string): string => {
    const found = ids[text];
    if (found === undefined) {
      throw new Error(`No seeded node "${text}"`);
    }
    return found;
  };
  return { owner, editor, slug, title, map, id };
}
