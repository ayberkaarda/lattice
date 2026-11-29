import { EnvironmentInjector, createEnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { TEST_USER } from '../testing/auth-fixtures';
import { FakeChannelHub, FakeLockManager } from '../testing/session-fakes';
import { settle } from '../testing/http-testing';
import {
  SESSION_CHANNEL_FACTORY,
  SESSION_CHANNEL_NAME,
  SESSION_GENERATION_LOCK_PREFIX,
  SESSION_HANDOVER_TIMEOUT_MS,
  SESSION_LOCK_MANAGER,
  SESSION_LOCK_NAME,
  type SessionMessage,
  SessionSync,
  browserLockManager,
  parseGeneration,
  parseSessionMessage,
} from './session-sync';

describe('parseSessionMessage', () => {
  it('accepts well-formed messages', () => {
    const token = { kind: 'token', access: 'a', accessExpiresAt: 'later', user: TEST_USER };
    const signedIn = { ...token, kind: 'signed-in' };

    expect(parseSessionMessage(token)).toEqual(token);
    expect(parseSessionMessage(signedIn)).toEqual(signedIn);
    expect(parseSessionMessage({ kind: 'signed-out', extra: 1 })).toEqual({ kind: 'signed-out' });
    expect(parseSessionMessage({ kind: 'profile-changed', userId: 'u-1' })).toEqual({
      kind: 'profile-changed',
      userId: 'u-1',
    });
    expect(parseSessionMessage({ kind: 'profile-changed', userId: '' })).toBeNull();
  });

  it.each([
    null,
    'signed-out',
    [],
    { kind: 'token', access: '', accessExpiresAt: 'later' },
    { kind: 'token', access: 'a' },
    { kind: 'token', access: 'a', accessExpiresAt: 'later' },
    { kind: 'state-request', generation: 1 },
    { kind: 'signed-in', access: 'a', accessExpiresAt: 'later', user: { id: 'u' } },
    { kind: 'signed-in', access: 'a', accessExpiresAt: 'later', user: null },
    { kind: 'other', access: 'a', accessExpiresAt: 'later' },
  ])('drops a malformed message %#', (data) => {
    expect(parseSessionMessage(data)).toBeNull();
  });
});

describe('browserLockManager', () => {
  it('returns null where the Web Locks API is missing', () => {
    expect(browserLockManager(undefined)).toBeNull();
    expect(browserLockManager({} as Navigator)).toBeNull();
  });

  it('runs the task inside navigator.locks and returns its result', async () => {
    const request = vi.fn((_name: string, callback: () => Promise<void>) => callback());
    const nav = { locks: { request } } as unknown as Navigator;

    const result = await browserLockManager(nav)?.request('name', () => Promise.resolve(42));

    expect(result).toBe(42);
    expect(request).toHaveBeenCalledWith('name', expect.any(Function));
  });

  it('lists the held lock names from navigator.locks.query', async () => {
    const query = vi.fn(() =>
      Promise.resolve({ held: [{ name: 'a' }, { name: undefined }, { name: 'b' }], pending: [] }),
    );
    const withQuery = { locks: { request: vi.fn(), query } } as unknown as Navigator;
    const withoutQuery = { locks: { request: vi.fn() } } as unknown as Navigator;

    await expect(browserLockManager(withQuery)?.held()).resolves.toEqual(['a', 'b']);
    await expect(browserLockManager(withoutQuery)?.held()).resolves.toEqual([]);
  });
});

describe('parseGeneration', () => {
  it('reads a positive integer generation and ignores anything else', () => {
    expect(parseGeneration({ kind: 'signed-out', generation: 3 })).toBe(3);
    expect(parseGeneration({ kind: 'signed-out' })).toBeNull();
    expect(parseGeneration({ kind: 'signed-out', generation: 0 })).toBeNull();
    expect(parseGeneration({ kind: 'signed-out', generation: 1.5 })).toBeNull();
    expect(parseGeneration({ kind: 'signed-out', generation: '2' })).toBeNull();
    expect(parseGeneration(null)).toBeNull();
  });
});

describe('SessionSync hand-over', () => {
  interface Tab {
    readonly injector: EnvironmentInjector;
    readonly sync: SessionSync;
    readonly received: SessionMessage[];
  }

  function openTab(locks: FakeLockManager, hub: FakeChannelHub, timeoutMs = 60_000): Tab {
    const injector = createEnvironmentInjector(
      [
        SessionSync,
        { provide: SESSION_LOCK_MANAGER, useValue: locks },
        { provide: SESSION_CHANNEL_FACTORY, useValue: () => hub.open() },
        { provide: SESSION_HANDOVER_TIMEOUT_MS, useValue: timeoutMs },
      ],
      TestBed.inject(EnvironmentInjector),
    );
    const sync = injector.get(SessionSync);
    const received: SessionMessage[] = [];
    sync.subscribe((message) => received.push(message));
    return { injector, sync, received };
  }

  const token = {
    kind: 'token',
    access: 'token-2',
    accessExpiresAt: 'later',
    user: TEST_USER,
  } as const;

  async function generationLocks(locks: FakeLockManager): Promise<string[]> {
    return (await locks.held()).filter((name) => name.startsWith(SESSION_GENERATION_LOCK_PREFIX));
  }

  it('the next lock holder waits for a hand-over that has not reached it yet', async () => {
    const locks = new FakeLockManager();
    const hub = new FakeChannelHub();
    const first = openTab(locks, hub);
    const second = openTab(locks, hub);
    await settle();

    hub.pause();
    await first.sync.exclusive(() => first.sync.handOver(token));
    let caughtUp = false;
    const turn = second.sync.exclusive(async () => {
      await second.sync.catchUp();
      caughtUp = true;
      return [...second.received];
    });
    await settle(30);
    expect(caughtUp).toBe(false);

    hub.resume();
    await expect(turn).resolves.toEqual([token]);
    expect(hub.sent[0]).toEqual({ ...token, generation: 1 });
    expect(hub.sent).toContainEqual({ kind: 'state-request', generation: 1 });
    first.injector.destroy();
    second.injector.destroy();
  });

  it('does not wait when it already received the latest hand-over', async () => {
    const locks = new FakeLockManager();
    const hub = new FakeChannelHub();
    const first = openTab(locks, hub);
    const second = openTab(locks, hub);
    await settle();

    await first.sync.exclusive(() => first.sync.handOver(token));
    await settle();
    await second.sync.exclusive(() => second.sync.catchUp());
    // Its own hand-over is known to the tab that made it.
    await first.sync.exclusive(() => first.sync.catchUp());

    expect(second.received).toEqual([token]);
    first.injector.destroy();
    second.injector.destroy();
  });

  it('reports an unknown state after the timeout when a hand-over never arrives', async () => {
    const locks = new FakeLockManager();
    const hub = new FakeChannelHub();
    const first = openTab(locks, hub);
    const second = openTab(locks, hub, 5);
    await settle();

    hub.pause();
    await first.sync.exclusive(() => first.sync.handOver(token));
    await expect(second.sync.exclusive(() => second.sync.catchUp())).resolves.toBe('unknown');

    expect(second.received).toEqual([]);
    first.injector.destroy();
    second.injector.destroy();
  });

  it('keeps only the newest generation lock and releases it when the tabs close', async () => {
    const locks = new FakeLockManager();
    const hub = new FakeChannelHub();
    const first = openTab(locks, hub);
    const second = openTab(locks, hub);
    await settle();

    await first.sync.exclusive(() => first.sync.handOver(token));
    expect(await generationLocks(locks)).toEqual([`${SESSION_GENERATION_LOCK_PREFIX}1`]);
    await first.sync.exclusive(() => first.sync.handOver(token));
    await settle();
    expect(await generationLocks(locks)).toEqual([`${SESSION_GENERATION_LOCK_PREFIX}2`]);

    await second.sync.exclusive(() => second.sync.handOver({ kind: 'signed-out' }));
    await settle();
    expect(await generationLocks(locks)).toEqual([`${SESSION_GENERATION_LOCK_PREFIX}3`]);
    expect(first.received).toEqual([{ kind: 'signed-out' }]);

    // Every tab that knows the newest generation keeps its marker alive.
    second.injector.destroy();
    await settle();
    expect(await generationLocks(locks)).toEqual([`${SESSION_GENERATION_LOCK_PREFIX}3`]);
    first.injector.destroy();
    await settle();
    expect(await generationLocks(locks)).toEqual([]);
  });

  it('a tab that opened after a hand-over gets it repeated on request', async () => {
    const locks = new FakeLockManager();
    const hub = new FakeChannelHub();
    const first = openTab(locks, hub);
    await first.sync.exclusive(() => first.sync.handOver(token));
    const late = openTab(locks, hub);

    await expect(late.sync.exclusive(() => late.sync.catchUp())).resolves.toBe('current');

    expect(late.received).toEqual([token]);
    first.injector.destroy();
    late.injector.destroy();
  });

  it('never repeats a hand-over that an unnumbered sign-out made obsolete', async () => {
    const locks = new FakeLockManager();
    const hub = new FakeChannelHub();
    const first = openTab(locks, hub);
    await first.sync.exclusive(() => first.sync.handOver(token));
    first.sync.publish({ kind: 'signed-out' });
    const late = openTab(locks, hub, 5);

    await expect(late.sync.exclusive(() => late.sync.catchUp())).resolves.toBe('unknown');

    expect(late.received).toEqual([]);
    first.injector.destroy();
    late.injector.destroy();
  });

  it('reports an unknown state when a newer hand-over exists but there is no channel', async () => {
    const locks = new FakeLockManager();
    const hub = new FakeChannelHub();
    const first = openTab(locks, hub);
    await first.sync.exclusive(() => first.sync.handOver(token));
    const injector = createEnvironmentInjector(
      [
        SessionSync,
        { provide: SESSION_LOCK_MANAGER, useValue: locks },
        { provide: SESSION_CHANNEL_FACTORY, useValue: () => null },
      ],
      TestBed.inject(EnvironmentInjector),
    );

    await expect(injector.get(SessionSync).catchUp()).resolves.toBe('unknown');
    injector.destroy();
    first.injector.destroy();
  });

  it('drops a hand-over older than one it already applied', async () => {
    const hub = new FakeChannelHub();
    const tab = openTab(new FakeLockManager(), hub);
    const newer = { kind: 'signed-out' } as const;

    hub.inject({ ...newer, generation: 3 });
    hub.inject({ ...token, generation: 2 });
    hub.inject({ ...token, generation: 3 });
    await settle();

    expect(tab.received).toEqual([newer]);
    tab.injector.destroy();
  });

  it('works from its own state when the lock snapshot fails', async () => {
    const locks = new FakeLockManager();
    vi.spyOn(locks, 'held').mockRejectedValue(new Error('unavailable'));
    const hub = new FakeChannelHub();
    const tab = openTab(locks, hub);

    await tab.sync.exclusive(async () => {
      await tab.sync.catchUp();
      await tab.sync.handOver(token);
    });

    expect(hub.sent).toEqual([{ ...token, generation: 1 }]);
    tab.injector.destroy();
  });
});

describe('SessionSync', () => {
  it('uses the browser channel and Web Locks by default', async () => {
    TestBed.configureTestingModule({});
    const factory = TestBed.inject(SESSION_CHANNEL_FACTORY);
    const channel = factory();
    channel?.close();

    expect(channel).toBeInstanceOf(BroadcastChannel);
    expect(TestBed.inject(SESSION_LOCK_MANAGER)).toBeNull();
    await expect(TestBed.inject(SessionSync).exclusive(() => Promise.resolve('ran'))).resolves.toBe(
      'ran',
    );
  });

  it('opens no channel where BroadcastChannel is missing', () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    try {
      TestBed.configureTestingModule({});
      expect(TestBed.inject(SESSION_CHANNEL_FACTORY)()).toBeNull();
      const sync = TestBed.inject(SessionSync);
      expect(() => {
        sync.publish({ kind: 'signed-out' });
      }).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('delivers valid messages from other tabs and stops after unsubscribe', async () => {
    const hub = new FakeChannelHub();
    TestBed.configureTestingModule({
      providers: [
        { provide: SESSION_CHANNEL_FACTORY, useValue: () => hub.open() },
        { provide: SESSION_LOCK_MANAGER, useValue: new FakeLockManager() },
      ],
    });
    const sync = TestBed.inject(SessionSync);
    const received: SessionMessage[] = [];
    const stop = sync.subscribe((message) => received.push(message));

    hub.inject({ kind: 'signed-out' });
    hub.inject({ kind: 'nonsense' });
    await settle();
    stop();
    hub.inject({ kind: 'signed-out' });
    await settle();

    expect(received).toEqual([{ kind: 'signed-out' }]);
  });

  it('serializes tasks through the named lock', async () => {
    const locks = new FakeLockManager();
    const request = vi.spyOn(locks, 'request');
    TestBed.configureTestingModule({
      providers: [
        { provide: SESSION_CHANNEL_FACTORY, useValue: () => null },
        { provide: SESSION_LOCK_MANAGER, useValue: locks },
      ],
    });
    const sync = TestBed.inject(SessionSync);
    const order: string[] = [];
    let release: () => void = () => undefined;

    const first = sync.exclusive(
      () =>
        new Promise<void>((resolve) => {
          order.push('first:start');
          release = () => {
            order.push('first:end');
            resolve();
          };
        }),
    );
    const second = sync.exclusive(() => {
      order.push('second');
      return Promise.resolve();
    });
    await settle();
    release();
    await Promise.all([first, second]);

    expect(order).toEqual(['first:start', 'first:end', 'second']);
    expect(request).toHaveBeenCalledWith(SESSION_LOCK_NAME, expect.any(Function));
  });

  it('closes the channel when the injector is destroyed', () => {
    const close = vi.fn();
    TestBed.configureTestingModule({
      providers: [
        {
          provide: SESSION_CHANNEL_FACTORY,
          useValue: () => ({ postMessage: vi.fn(), addEventListener: vi.fn(), close }),
        },
      ],
    });
    TestBed.inject(SessionSync);

    TestBed.resetTestingModule();

    expect(close).toHaveBeenCalled();
    expect(SESSION_CHANNEL_NAME).toBe('lattice-auth');
  });
});
