import { render, screen } from '@testing-library/angular';

import { categoryForKey } from '../../../shared/ui';
import type { PresenceVM } from '../model/map-model';
import {
  type Collaborator,
  collaboratorsOf,
  remoteCursorsOf,
  remoteMarksOf,
  UNKNOWN_PERSON,
} from './collaborators';
import { PresenceBar } from './presence-bar';

const SELF = 'user-self';

function entry(
  connectionId: string,
  userId: string,
  extra: Partial<PresenceVM> = {},
): [string, PresenceVM] {
  return [
    connectionId,
    {
      connectionId,
      userId,
      selection: [],
      editing: null,
      cursor: null,
      seenAt: 0,
      cursorSeenAt: 0,
      ...extra,
    },
  ];
}

const PEOPLE = new Map([
  ['user-grace', { name: 'Grace Hopper', avatarUrl: null }],
  ['user-alan', { name: 'Alan Turing', avatarUrl: 'https://example.com/alan.png' }],
]);

const PRESENCE = new Map([
  entry('c-self', SELF, { selection: ['n0'], cursor: { x: 1, y: 1 } }),
  entry('c-grace-1', 'user-grace', { selection: ['n1', 'n2'], cursor: { x: 5, y: 6 } }),
  entry('c-grace-2', 'user-grace', { editing: 'n3', selection: ['n3'] }),
  entry('c-alan', 'user-alan', { selection: ['n1'] }),
  entry('c-ghost', 'user-ghost', { cursor: { x: 0, y: 0 } }),
]);

describe('collaborators', () => {
  it('merges tabs per user, leaves out the signed-in user and sorts by name', () => {
    const people = collaboratorsOf(PRESENCE, PEOPLE, SELF);
    expect(people.map((person) => person.name)).toEqual([
      'Alan Turing',
      'Grace Hopper',
      UNKNOWN_PERSON,
    ]);
    const grace = people[1];
    expect(grace?.connections).toEqual(['c-grace-1', 'c-grace-2']);
    expect(grace?.editing).toBe(true);
    expect(grace?.category).toBe(categoryForKey('user-grace'));
    expect(people[0]?.avatarUrl).toBe('https://example.com/alan.png');
    expect(collaboratorsOf(PRESENCE, PEOPLE, null)).toHaveLength(4);
  });

  it('outlines selected and edited nodes of other connections', () => {
    const marks = remoteMarksOf(PRESENCE, SELF);
    expect(marks.map((mark) => mark.key)).toEqual([
      'c-grace-1:n1',
      'c-grace-1:n2',
      'c-grace-2:n3',
      'c-alan:n1',
    ]);
    expect(marks[3]?.category).toBe(categoryForKey('user-alan'));
  });

  it('shows the pointers other connections shared', () => {
    expect(remoteCursorsOf(PRESENCE, PEOPLE, SELF)).toEqual([
      { id: 'c-grace-1', name: 'Grace Hopper', category: categoryForKey('user-grace'), x: 5, y: 6 },
      { id: 'c-ghost', name: UNKNOWN_PERSON, category: categoryForKey('user-ghost'), x: 0, y: 0 },
    ]);
  });
});

function person(name: string, editing = false): Collaborator {
  return {
    userId: `user-${name}`,
    name,
    avatarUrl: null,
    category: categoryForKey(name),
    connections: [`c-${name}`],
    editing,
  };
}

describe('PresenceBar', () => {
  it('renders nothing when nobody else is here', async () => {
    const { container } = await render(PresenceBar, { inputs: { people: [] } });
    expect(container.querySelector('ul')).toBeNull();
  });

  it('labels each face and says who is editing', async () => {
    await render(PresenceBar, { inputs: { people: [person('Grace', true)] } });
    expect(screen.getByRole('list', { name: '1 other person on this map' })).toBeTruthy();
    expect(screen.getByLabelText('Grace is editing')).toBeTruthy();
  });

  it('collapses the rest into a count with their names', async () => {
    const people = ['Ada', 'Alan', 'Edsger', 'Grace', 'Barbara'].map((name) => person(name));
    const { container } = await render(PresenceBar, { inputs: { people } });
    expect(screen.getByRole('list', { name: '5 other people on this map' })).toBeTruthy();
    expect(container.querySelectorAll('app-avatar')).toHaveLength(3);
    expect(screen.getByLabelText('Grace, Barbara').textContent).toContain('+2');
  });

  it('shows everyone when they fit', async () => {
    const people = ['Ada', 'Alan', 'Edsger', 'Grace'].map((name) => person(name));
    const { container } = await render(PresenceBar, { inputs: { people } });
    expect(container.querySelectorAll('app-avatar')).toHaveLength(4);
    expect(container.querySelector('.more')).toBeNull();
  });
});
