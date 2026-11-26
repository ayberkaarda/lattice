import { TestBed } from '@angular/core/testing';

import { TEST_USER } from '../testing/auth-fixtures';
import { FakeChannelHub, FakeLockManager } from '../testing/session-fakes';
import { settle } from '../testing/http-testing';
import {
  SESSION_CHANNEL_FACTORY,
  SESSION_CHANNEL_NAME,
  SESSION_LOCK_MANAGER,
  SESSION_LOCK_NAME,
  type SessionMessage,
  SessionSync,
  browserLockManager,
  parseSessionMessage,
} from './session-sync';

describe('parseSessionMessage', () => {
  it('accepts well-formed messages', () => {
    const token = { kind: 'token', access: 'a', accessExpiresAt: 'later' };
    const signedIn = { ...token, kind: 'signed-in', user: TEST_USER };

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
