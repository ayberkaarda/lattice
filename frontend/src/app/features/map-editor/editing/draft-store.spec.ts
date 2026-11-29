import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { AuthStore } from '../../../core/auth/auth.store';
import { DraftKeeper, type KeptDraft } from './draft-store';

const DRAFT: KeptDraft = { nodeId: 'n1', text: 'Half a thought', baseText: 'Idea' };

function setup(initialUser: string | null = 'user-a') {
  const user = signal<{ id: string } | null>(initialUser === null ? null : { id: initialUser });
  TestBed.configureTestingModule({
    providers: [{ provide: AuthStore, useValue: { user } }],
  });
  const keeper = TestBed.inject(DraftKeeper);
  TestBed.tick();
  return { keeper, user };
}

describe('DraftKeeper', () => {
  it('keeps a draft per account and map', () => {
    const { keeper } = setup();
    keeper.keep('user-a', 'map-1', DRAFT);
    expect(keeper.peek('user-a', 'map-1')).toEqual(DRAFT);
    expect(keeper.peek('user-a', 'map-2')).toBeNull();
    expect(keeper.peek('user-b', 'map-1')).toBeNull();
    keeper.forget('user-a', 'map-1');
    expect(keeper.peek('user-a', 'map-1')).toBeNull();
  });

  it('forgets every draft when the signed-in account changes or signs out', () => {
    const { keeper, user } = setup();
    keeper.keep('user-a', 'map-1', DRAFT);
    user.set({ id: 'user-b' });
    TestBed.tick();
    expect(keeper.size).toBe(0);

    keeper.keep('user-b', 'map-1', DRAFT);
    user.set(null);
    TestBed.tick();
    expect(keeper.size).toBe(0);
  });

  it('keeps drafts while the same account stays signed in', () => {
    const { keeper, user } = setup();
    keeper.keep('user-a', 'map-1', DRAFT);
    user.set({ id: 'user-a' });
    TestBed.tick();
    expect(keeper.peek('user-a', 'map-1')).toEqual(DRAFT);
  });
});
