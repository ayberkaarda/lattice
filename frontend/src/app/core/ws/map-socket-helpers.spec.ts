import { TestBed } from '@angular/core/testing';

import { AuthStore } from '../auth/auth.store';
import { backoffDelay, retryDelayFromDetail } from './backoff';
import { parseInbound } from './inbound';
import {
  DEFAULT_MAP_SOCKET_OPTIONS,
  MAP_SOCKET_AUTH,
  MAP_SOCKET_LOGGER,
  MAP_SOCKET_OPTIONS,
  SOCKET_CLOCK,
  WEB_SOCKET_FACTORY,
} from './map-socket-env';
import { mapSocketUrl } from './ws-url';

const MAP_ID = '01900000-0000-7000-8000-000000000001';
const TICKET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq';

describe('mapSocketUrl', () => {
  it.each([
    [
      '/ws',
      'https://lattice.example/app/',
      `wss://lattice.example/ws/maps/${MAP_ID}/?ticket=${TICKET}`,
    ],
    ['/ws/', 'http://localhost:4200/', `ws://localhost:4200/ws/maps/${MAP_ID}/?ticket=${TICKET}`],
    [
      'wss://rt.example/ws#x',
      'https://lattice.example/',
      `wss://rt.example/ws/maps/${MAP_ID}/?ticket=${TICKET}`,
    ],
    [
      'ws://127.0.0.1:8000/ws',
      'http://localhost/',
      `ws://127.0.0.1:8000/ws/maps/${MAP_ID}/?ticket=${TICKET}`,
    ],
  ])('builds the socket URL from %s', (base, documentBase, expected) => {
    expect(mapSocketUrl(base, documentBase, MAP_ID, TICKET)).toBe(expected);
  });

  it('encodes the map id and ticket', () => {
    expect(mapSocketUrl('/ws', 'http://localhost/', 'a/b', 'x&y')).toBe(
      'ws://localhost/ws/maps/a%2Fb/?ticket=x%26y',
    );
  });

  it('rejects a base that is not http or ws', () => {
    expect(() =>
      mapSocketUrl('ftp://files.example/ws', 'http://localhost/', MAP_ID, TICKET),
    ).toThrow('WS_URL must use ws, wss, http or https.');
  });
});

describe('backoffDelay', () => {
  it('doubles from the base to the ceiling with ±20 % jitter', () => {
    expect(
      [0, 1, 2, 3, 4, 5, 6, 7].map((attempt) => backoffDelay(attempt, 0.5, 500, 30_000)),
    ).toEqual([500, 1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
    expect(backoffDelay(3, 0, 500, 30_000)).toBe(3200);
    expect(backoffDelay(3, 0.999, 500, 30_000)).toBe(4798);
  });

  it('stays within the base and the ceiling', () => {
    expect(backoffDelay(0, 0, 500, 30_000)).toBe(500);
    expect(backoffDelay(-3, 0.5, 500, 30_000)).toBe(500);
    expect(backoffDelay(1000, 0.999, 500, 30_000)).toBe(30_000);
  });
});

describe('retryDelayFromDetail', () => {
  it.each([
    ['Too many presence updates; retry in 0.100 s.', 100],
    ['Too many operations; retry in 2.5 s.', 2500],
    ['Too many presence updates.', null],
  ])('reads %s as %s', (detail, expected) => {
    expect(retryDelayFromDetail(detail)).toBe(expected);
  });
});

describe('parseInbound', () => {
  it('accepts a valid hello', () => {
    const hello = { type: 'hello', connection_id: 'c', version: 0, role: 'owner', presence: [] };
    expect(parseInbound(JSON.stringify(hello))).toEqual({ ok: true, message: hello });
  });

  it.each([
    [42, 'non-text frame'],
    ['{', 'frame is not JSON'],
    ['null', 'unknown message type'],
    ['{"type":"constructor"}', 'unknown message type'],
    ['{"type":"op.submit"}', 'unknown message type'],
    [
      '{"type":"pong","version":1,"extra":true}',
      'invalid pong message at "" (additionalProperties)',
    ],
  ])('rejects %s', (frame, problem) => {
    expect(parseInbound(frame)).toEqual({ ok: false, problem });
  });
});

describe('map socket defaults', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses the documented timings', () => {
    TestBed.configureTestingModule({});
    const options = TestBed.inject(MAP_SOCKET_OPTIONS);
    expect(options).toBe(DEFAULT_MAP_SOCKET_OPTIONS);
    expect(options.heartbeatMs).toBe(25_000);
    expect(options.renewMs).toBeLessThan(15 * 60_000);
    expect([options.backoffBaseMs, options.backoffMaxMs]).toEqual([500, 30_000]);
  });

  it('opens browser sockets', () => {
    const opened: string[] = [];
    class StubSocket {
      readonly url: string;
      constructor(url: string) {
        this.url = url;
        opened.push(url);
      }
    }
    vi.stubGlobal('WebSocket', StubSocket);
    TestBed.configureTestingModule({});
    const socket = TestBed.inject(WEB_SOCKET_FACTORY)('ws://localhost/ws/maps/x/?ticket=t');
    expect(socket).toBeInstanceOf(StubSocket);
    expect(opened).toEqual(['ws://localhost/ws/maps/x/?ticket=t']);
  });

  it('uses the real timers, clock and randomness', () => {
    vi.useFakeTimers();
    try {
      TestBed.configureTestingModule({});
      const clock = TestBed.inject(SOCKET_CLOCK);
      const calls: string[] = [];
      clock.setTimeout(() => calls.push('ran'), 10);
      const cancelled = clock.setTimeout(() => calls.push('cancelled'), 10);
      clock.clearTimeout(cancelled);
      vi.advanceTimersByTime(10);
      expect(calls).toEqual(['ran']);
      expect(clock.now()).toBe(Date.now());
      const value = clock.random();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs with a prefix', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    TestBed.configureTestingModule({});
    TestBed.inject(MAP_SOCKET_LOGGER)('dropped a frame');
    expect(warn).toHaveBeenCalledWith('[map socket] dropped a frame');
  });

  it.each([
    ['fresh-token', true],
    [null, false],
  ])('refreshes through the auth store (%s)', async (fresh, expected) => {
    const refreshAccessToken = vi.fn(() => Promise.resolve(fresh));
    TestBed.configureTestingModule({
      providers: [
        {
          provide: AuthStore,
          useValue: { refreshAccessToken, accessToken: () => 'stale', sessionEpoch: () => 4 },
        },
      ],
    });
    await expect(TestBed.inject(MAP_SOCKET_AUTH).refresh()).resolves.toBe(expected);
    expect(refreshAccessToken).toHaveBeenCalledWith('stale', 4);
  });
});
