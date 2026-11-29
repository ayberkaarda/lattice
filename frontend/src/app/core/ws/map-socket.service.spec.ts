import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';

import { problemBody } from '../testing/auth-fixtures';
import { type FakeWebSocket, FakeWebSocketServer, ManualClock } from '../testing/fake-websocket';
import { expectRequest, provideApiTesting, settle } from '../testing/http-testing';
import {
  CLIENT_ID,
  MAP_ID,
  NODE_ID,
  TICKET,
  TICKET_2,
  broadcast,
  createOperation,
  hello,
} from '../testing/map-fixtures';
import type { OperationSubmission } from './generated/messages';
import type { MapSocketMessage } from './inbound';
import {
  DEFAULT_MAP_SOCKET_OPTIONS,
  MAP_SOCKET_AUTH,
  MAP_SOCKET_LOGGER,
  MAP_SOCKET_OPTIONS,
  type MapSocketOptions,
  SOCKET_CLOCK,
  WEB_SOCKET_FACTORY,
} from './map-socket-env';
import { MapSocketService } from './map-socket.service';

const OTHER_MAP = '01900000-0000-7000-8000-0000000000ff';
const TICKETS = '/api/v1/realtime/tickets/';

const SETTINGS_SUBMISSION: OperationSubmission = {
  client_id: CLIENT_ID,
  client_seq: 1,
  kind: 'map.update_settings',
  payload: { settings_patch: { theme: 'moss' } },
};

interface Harness {
  readonly service: MapSocketService;
  readonly backend: HttpTestingController;
  readonly server: FakeWebSocketServer;
  readonly clock: ManualClock;
  readonly logs: string[];
  readonly received: MapSocketMessage[];
  readonly refresh: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
}

let active: HttpTestingController | null = null;

function setup(options: Partial<MapSocketOptions> = {}): Harness {
  const server = new FakeWebSocketServer();
  const clock = new ManualClock();
  const logs: string[] = [];
  const refresh = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));
  TestBed.configureTestingModule({
    providers: [
      ...provideApiTesting(),
      { provide: WEB_SOCKET_FACTORY, useValue: server.factory },
      { provide: SOCKET_CLOCK, useValue: clock },
      { provide: MAP_SOCKET_OPTIONS, useValue: { ...DEFAULT_MAP_SOCKET_OPTIONS, ...options } },
      { provide: MAP_SOCKET_AUTH, useValue: { refresh } },
      { provide: MAP_SOCKET_LOGGER, useValue: (message: string) => logs.push(message) },
    ],
  });
  const service = TestBed.inject(MapSocketService);
  const received: MapSocketMessage[] = [];
  active = TestBed.inject(HttpTestingController);
  service.messages.subscribe((message) => received.push(message));
  return {
    service,
    backend: TestBed.inject(HttpTestingController),
    server,
    clock,
    logs,
    received,
    refresh,
  };
}

async function answerTicket(harness: Harness, ticket = TICKET): Promise<void> {
  const request = await expectRequest(harness.backend, TICKETS);
  expect(request.request.method).toBe('POST');
  request.flush({ ticket, expires_in: 30 }, { status: 201, statusText: 'Created' });
  await settle();
}

async function refuseTicket(
  harness: Harness,
  reason: Parameters<typeof problemBody>[0],
  status: number,
  headers: Record<string, string> = {},
): Promise<void> {
  (await expectRequest(harness.backend, TICKETS)).flush(problemBody(reason, status), {
    status,
    statusText: 'Error',
    headers,
  });
  await settle();
}

/** Fetches the ticket, opens the socket and delivers hello. */
async function establish(harness: Harness, version = 3): Promise<FakeWebSocket> {
  await answerTicket(harness);
  const socket = harness.server.last;
  socket.open();
  socket.receive(hello(version));
  return socket;
}

async function connected(harness: Harness, version = 3): Promise<FakeWebSocket> {
  harness.service.connect(MAP_ID);
  return establish(harness, version);
}

function typesSent(socket: FakeWebSocket): unknown[] {
  return socket.sentMessages.map((message) => (message as { type: unknown }).type);
}

describe('MapSocketService', () => {
  afterEach(() => {
    active?.verify();
    active = null;
  });

  describe('connecting', () => {
    it('fetches a ticket, opens the map socket and becomes open on hello', async () => {
      const harness = setup();
      const { service } = harness;
      expect(service.state()).toBe('idle');

      service.connect(MAP_ID);
      expect(service.state()).toBe('connecting');
      expect(service.mapId()).toBe(MAP_ID);
      const request = await expectRequest(harness.backend, TICKETS);
      expect(request.request.body).toEqual({ map_id: MAP_ID });
      request.flush({ ticket: TICKET, expires_in: 30 }, { status: 201, statusText: 'Created' });
      await settle();

      const socket = harness.server.last;
      const expected = new URL(`/ws/maps/${MAP_ID}/`, document.baseURI);
      expected.protocol = expected.protocol === 'https:' ? 'wss:' : 'ws:';
      expect(socket.url).toBe(`${expected.toString()}?ticket=${TICKET}`);
      socket.open();
      expect(service.state()).toBe('connecting');

      socket.receive(hello(7, 'viewer'));
      expect(service.state()).toBe('open');
      expect(service.watermark()).toBe(7);
      expect(service.role()).toBe('viewer');
      expect(harness.received.map((message) => message.type)).toEqual(['hello']);
    });

    it('ignores a second connect to the same map', async () => {
      const harness = setup();
      await connected(harness);
      harness.service.connect(MAP_ID);
      expect(harness.backend.match(TICKETS)).toEqual([]);
      expect(harness.server.sockets).toHaveLength(1);
    });

    it('closes the old socket when another map is selected', async () => {
      const harness = setup();
      const first = await connected(harness);
      harness.service.connect(OTHER_MAP);
      expect(first.closedWith).toBe(1000);
      expect(harness.service.watermark()).toBeNull();
      await answerTicket(harness);
      expect(harness.server.last.url).toContain(`/maps/${OTHER_MAP}/`);

      // Late events of the old socket are ignored.
      first.receive(hello(99));
      expect(harness.service.watermark()).toBeNull();
    });

    it('drops a ticket that arrives after disconnect', async () => {
      const harness = setup();
      harness.service.connect(MAP_ID);
      harness.service.disconnect();
      expect(harness.service.state()).toBe('idle');
      await answerTicket(harness);
      expect(harness.server.sockets).toEqual([]);
      expect(harness.clock.pending).toBe(0);
    });

    it('drops a ticket failure that arrives after disconnect', async () => {
      const harness = setup();
      harness.service.connect(MAP_ID);
      harness.service.disconnect();
      await refuseTicket(harness, 'MAP_ARCHIVED', 409);
      expect(harness.service.state()).toBe('idle');
      expect(harness.service.stop()).toBeNull();
    });

    it('retries when the socket cannot be created', async () => {
      const harness = setup();
      harness.server.failNext = new Error('blocked');
      harness.service.connect(MAP_ID);
      await answerTicket(harness);
      expect(harness.logs).toContain('could not open the socket');
      expect(harness.service.state()).toBe('connecting');
      expect(harness.clock.nextDelay).toBe(500);
    });

    it('disconnects when its injector is destroyed', async () => {
      const harness = setup();
      const socket = await connected(harness);
      let completed = false;
      harness.service.messages.subscribe({ complete: () => (completed = true) });
      harness.backend.verify();
      active = null;
      TestBed.resetTestingModule();
      expect(socket.closedWith).toBe(1000);
      expect(completed).toBe(true);
    });
  });

  describe('heartbeat', () => {
    it('pings every 25 s and takes the watermark from pong', async () => {
      const harness = setup();
      const socket = await connected(harness);
      harness.clock.advance(24_999);
      expect(typesSent(socket)).toEqual([]);
      harness.clock.advance(1);
      expect(typesSent(socket)).toEqual(['ping']);
      socket.receive({ type: 'pong', version: 9 });
      expect(harness.service.watermark()).toBe(9);
      harness.clock.advance(25_000);
      expect(typesSent(socket)).toEqual(['ping', 'ping']);
    });

    it('keeps one heartbeat when hello is re-sent for a role change', async () => {
      const harness = setup();
      const socket = await connected(harness);
      socket.receive(hello(4, 'viewer'));
      expect(harness.service.role()).toBe('viewer');
      expect(harness.service.watermark()).toBe(4);
      harness.clock.advance(25_000);
      expect(typesSent(socket)).toEqual(['ping']);
    });

    it('reconnects when hello does not arrive within the handshake deadline', async () => {
      const harness = setup();
      harness.service.connect(MAP_ID);
      await answerTicket(harness);
      const socket = harness.server.last;
      socket.open();
      harness.clock.advance(59_999);
      expect(socket.closedWith).toBeNull();
      harness.clock.advance(1);
      expect(socket.closedWith).toBe(4000);
      expect(harness.logs).toContain('no hello from the server; reconnecting');
      expect(harness.service.state()).toBe('connecting');
      expect(harness.clock.nextDelay).toBe(500);
      harness.clock.advance(500);
      await establish(harness);
      expect(harness.service.state()).toBe('open');
      expect(harness.server.sockets).toHaveLength(2);
    });

    it('cancels the handshake deadline on hello', async () => {
      const harness = setup();
      const socket = await connected(harness);
      socket.receive({ type: 'pong', version: 3 });
      harness.clock.advance(25_000);
      socket.receive({ type: 'pong', version: 3 });
      harness.clock.advance(25_000);
      socket.receive({ type: 'pong', version: 3 });
      harness.clock.advance(20_000);
      expect(socket.closedWith).toBeNull();
      expect(harness.service.state()).toBe('open');
    });

    it('reconnects when the server has been silent for 60 s', async () => {
      const harness = setup();
      const socket = await connected(harness);
      harness.clock.advance(50_000);
      expect(typesSent(socket)).toEqual(['ping', 'ping']);
      harness.clock.advance(25_000);
      expect(socket.closedWith).toBe(4000);
      expect(harness.service.state()).toBe('reconnecting');
      expect(harness.logs).toContain('no traffic from the server; reconnecting');
      harness.clock.advance(500);
      await establish(harness, 5);
      expect(harness.service.state()).toBe('open');
      expect(harness.server.sockets).toHaveLength(2);
    });
  });

  describe('renewal', () => {
    it('sends auth.renew with a fresh ticket on schedule', async () => {
      const harness = setup({ renewMs: 10_000 });
      const socket = await connected(harness);
      harness.clock.advance(10_000);
      await answerTicket(harness, TICKET_2);
      expect(socket.sentMessages).toEqual([{ type: 'auth.renew', ticket: TICKET_2 }]);
      harness.clock.advance(10_000);
      await answerTicket(harness, TICKET);
      expect(socket.sentMessages).toHaveLength(2);
    });

    it('retries a failed renewal ticket sooner', async () => {
      const harness = setup({ renewMs: 10_000, renewRetryMs: 2_000 });
      const socket = await connected(harness);
      harness.clock.advance(10_000);
      await refuseTicket(harness, 'RATE_LIMITED', 429);
      expect(harness.logs).toContain('could not fetch a renewal ticket; retrying');
      harness.clock.advance(2_000);
      await answerTicket(harness, TICKET_2);
      expect(socket.sentMessages).toEqual([{ type: 'auth.renew', ticket: TICKET_2 }]);
    });

    it('renews again soon when the server could not consume the ticket', async () => {
      const harness = setup({ renewMs: 10_000, renewRetryMs: 2_000 });
      const socket = await connected(harness);
      socket.receive({
        type: 'error',
        reason: 'SERVICE_UNAVAILABLE',
        detail: 'Try auth.renew again.',
      });
      harness.clock.advance(2_000);
      await answerTicket(harness, TICKET_2);
      expect(socket.sentMessages).toEqual([{ type: 'auth.renew', ticket: TICKET_2 }]);
    });

    it('drops a renewal ticket when the socket closed meanwhile', async () => {
      const harness = setup({ renewMs: 10_000 });
      const socket = await connected(harness);
      harness.clock.advance(10_000);
      const request = await expectRequest(harness.backend, TICKETS);
      socket.serverClose(1006);
      request.flush({ ticket: TICKET_2, expires_in: 30 }, { status: 201, statusText: 'Created' });
      await settle();
      expect(socket.sentMessages).toEqual([]);
    });

    it('drops a renewal failure when the socket closed meanwhile', async () => {
      const harness = setup({ renewMs: 10_000 });
      const socket = await connected(harness);
      harness.clock.advance(10_000);
      const request = await expectRequest(harness.backend, TICKETS);
      socket.serverClose(1006);
      request.flush(problemBody('RATE_LIMITED', 429), { status: 429, statusText: 'Error' });
      await settle();
      expect(harness.logs).not.toContain('could not fetch a renewal ticket; retrying');
    });
  });

  describe('reconnecting', () => {
    it('backs off exponentially from 0.5 s and resets after hello', async () => {
      const harness = setup();
      const socket = await connected(harness);
      socket.serverClose(1006);
      expect(harness.service.state()).toBe('reconnecting');
      expect(harness.clock.nextDelay).toBe(500);
      harness.clock.advance(500);
      await refuseTicket(harness, 'SERVICE_UNAVAILABLE', 503);
      expect(harness.clock.nextDelay).toBe(1000);
      harness.clock.advance(1000);
      await answerTicket(harness);
      harness.server.last.serverClose(1013);
      expect(harness.clock.nextDelay).toBe(2000);
      expect(harness.service.state()).toBe('reconnecting');
      harness.clock.advance(2000);
      await establish(harness);
      harness.server.last.serverClose(1001);
      expect(harness.clock.nextDelay).toBe(500);
    });

    it('applies jitter and the 30 s ceiling', async () => {
      const harness = setup();
      harness.clock.randomValue = 0;
      harness.service.connect(MAP_ID);
      await refuseTicket(harness, 'SERVICE_UNAVAILABLE', 503);
      expect(harness.clock.nextDelay).toBe(500);
      harness.clock.randomValue = 0.999;
      for (let attempt = 1; attempt < 8; attempt += 1) {
        harness.clock.advance(harness.clock.nextDelay ?? 0);
        await refuseTicket(harness, 'SERVICE_UNAVAILABLE', 503);
      }
      expect(harness.clock.nextDelay).toBe(30_000);
      expect(harness.service.state()).toBe('connecting');
    });

    it('honours Retry-After of a throttled ticket request', async () => {
      const harness = setup();
      harness.service.connect(MAP_ID);
      await refuseTicket(harness, 'RATE_LIMITED', 429, { 'Retry-After': '7' });
      expect(harness.clock.nextDelay).toBe(7000);
    });

    it('backs off for at least 5 s after 4429', async () => {
      const harness = setup();
      const socket = await connected(harness);
      socket.serverClose(4429);
      expect(harness.clock.nextDelay).toBe(5000);
      expect(harness.service.state()).toBe('reconnecting');
    });

    it('stops sending after the socket dropped', async () => {
      const harness = setup();
      const socket = await connected(harness);
      socket.serverClose(1006);
      expect(harness.service.submit(SETTINGS_SUBMISSION)).toBe('not-open');
      expect(harness.service.updatePresence({ selection: [] })).toBe(true);
      expect(socket.sent).toEqual([]);
    });
  });

  describe('close codes', () => {
    it.each([
      [4403, 'forbidden'],
      [4410, 'archived'],
    ] as const)('stops on %i and surfaces %s', async (code, reason) => {
      const harness = setup();
      const socket = await connected(harness);
      socket.serverClose(code);
      expect(harness.service.state()).toBe('stopped');
      expect(harness.service.stop()).toEqual({ reason, code });
      expect(harness.clock.pending).toBe(0);
    });

    it('refreshes authentication after 4401 and reconnects with a new ticket', async () => {
      const harness = setup();
      const socket = await connected(harness);
      socket.serverClose(4401);
      expect(harness.service.state()).toBe('reconnecting');
      await settle();
      expect(harness.refresh).toHaveBeenCalledTimes(1);
      await establish(harness);
      expect(harness.service.state()).toBe('open');

      // A later 4401 after a successful hello gets its own retry.
      harness.server.last.serverClose(4401);
      await settle();
      expect(harness.refresh).toHaveBeenCalledTimes(2);
      await answerTicket(harness);
      expect(harness.server.sockets).toHaveLength(3);
    });

    it('stops when 4401 repeats before the connection came up', async () => {
      const harness = setup();
      const socket = await connected(harness);
      socket.serverClose(4401);
      await settle();
      await answerTicket(harness);
      harness.server.last.serverClose(4401);
      await settle();
      expect(harness.refresh).toHaveBeenCalledTimes(1);
      expect(harness.service.stop()).toEqual({ reason: 'unauthenticated', code: 4401 });
    });

    it.each([
      ['rejects', () => Promise.resolve(false)],
      ['throws', () => Promise.reject(new Error('offline'))],
    ])('stops when the refresh %s', async (_name, refresh) => {
      const harness = setup();
      harness.refresh.mockImplementation(refresh);
      const socket = await connected(harness);
      socket.serverClose(4401);
      await settle();
      expect(harness.service.state()).toBe('stopped');
      expect(harness.service.stop()).toEqual({ reason: 'unauthenticated', code: 4401 });
    });

    it('drops a refresh result after disconnect', async () => {
      const harness = setup();
      const socket = await connected(harness);
      socket.serverClose(4401);
      harness.service.disconnect();
      await settle();
      expect(harness.backend.match(TICKETS)).toEqual([]);
      expect(harness.service.state()).toBe('idle');
    });

    it.each([
      ['MAP_ARCHIVED', 409, 'archived'],
      ['NOT_FOUND', 404, 'forbidden'],
      ['FORBIDDEN', 403, 'forbidden'],
      ['NOT_AUTHENTICATED', 401, 'unauthenticated'],
    ] as const)('stops when the ticket is refused with %s', async (problem, status, reason) => {
      const harness = setup();
      harness.service.connect(MAP_ID);
      await refuseTicket(harness, problem, status);
      expect(harness.service.state()).toBe('stopped');
      expect(harness.service.stop()).toEqual({ reason, code: null });
    });

    it('can connect again after stopping', async () => {
      const harness = setup();
      harness.service.connect(MAP_ID);
      await refuseTicket(harness, 'MAP_ARCHIVED', 409);
      harness.service.connect(MAP_ID);
      expect(harness.service.stop()).toBeNull();
      await establish(harness);
      expect(harness.service.state()).toBe('open');
    });
  });

  describe('inbound validation', () => {
    it('emits valid messages in order and drops invalid frames', async () => {
      const harness = setup();
      const socket = await connected(harness);
      const operation = createOperation(4);
      socket.receive(broadcast(operation));
      socket.receive('not json');
      socket.receive({ type: 'surprise' });
      socket.receive([1, 2]);
      socket.receive({ type: 'pong' });
      socket.receiveRaw(new ArrayBuffer(4));
      socket.receive({
        type: 'op.ack',
        client_id: CLIENT_ID,
        client_seq: 1,
        seq: 4,
        op: operation,
      });
      socket.receive({
        type: 'op.reject',
        client_id: CLIENT_ID,
        client_seq: 2,
        reason: 'VERSION_CONFLICT',
        detail: 'The node version has changed.',
      });
      socket.receive({ type: 'presence.snapshot', presence: [] });
      socket.receive({
        type: 'presence.update',
        connection_id: 'connection-b',
        user_id: CLIENT_ID,
        state: { cursor: { x: 1, y: 2 }, selection: [NODE_ID], editing: null },
      });
      socket.receive({
        type: 'error',
        reason: 'INVALID_PAYLOAD',
        detail: 'A frame needs a string type.',
      });

      expect(harness.received.map((message) => message.type)).toEqual([
        'hello',
        'op.broadcast',
        'op.ack',
        'op.reject',
        'presence.snapshot',
        'presence.update',
        'error',
      ]);
      expect(harness.logs).toEqual([
        'dropped a frame: frame is not JSON',
        'dropped a frame: unknown message type',
        'dropped a frame: unknown message type',
        'dropped a frame: invalid pong message at "" (required)',
        'dropped a frame: non-text frame',
      ]);
      expect(harness.service.state()).toBe('open');
    });

    it('does not take the watermark from an invalid pong', async () => {
      const harness = setup();
      const socket = await connected(harness, 3);
      socket.receive({ type: 'pong', version: -1 });
      expect(harness.service.watermark()).toBe(3);
    });
  });

  describe('sending', () => {
    it('sends op.submit with the exact submission', async () => {
      const harness = setup();
      harness.service.connect(MAP_ID);
      expect(harness.service.submit(SETTINGS_SUBMISSION)).toBe('not-open');
      const socket = await establish(harness);
      expect(harness.service.submit(SETTINGS_SUBMISSION)).toBe('sent');
      expect(socket.sentMessages).toEqual([{ type: 'op.submit', ...SETTINGS_SUBMISSION }]);
    });

    it('refuses a submission the contract rejects', async () => {
      const harness = setup();
      const socket = await connected(harness);
      const restore = {
        client_id: CLIENT_ID,
        client_seq: 1,
        kind: 'node.restore',
        payload: { node_id: NODE_ID, deleted_by_seq: 1 },
      } as unknown as OperationSubmission;
      expect(harness.service.submit(restore)).toBe('invalid');
      expect(harness.logs).toEqual(['refused an invalid op.submit (node.restore)']);
      expect(socket.sent).toEqual([]);
    });

    it('reports a failed send as not open', async () => {
      const harness = setup();
      const socket = await connected(harness);
      socket.failSend = new Error('closing');
      expect(harness.service.submit(SETTINGS_SUBMISSION)).toBe('not-open');
      expect(harness.logs).toEqual(['send failed']);
    });

    it('tolerates a socket that throws on close', async () => {
      const harness = setup();
      const socket = await connected(harness);
      socket.close = () => {
        throw new Error('already closed');
      };
      harness.service.disconnect();
      expect(harness.service.state()).toBe('idle');
    });
  });

  describe('presence', () => {
    it('coalesces updates to the latest state at most every 100 ms', async () => {
      const harness = setup();
      const socket = await connected(harness);
      expect(harness.service.updatePresence({ cursor: { x: 1, y: 1 } })).toBe(true);
      harness.service.updatePresence({ cursor: { x: 2, y: 2 } });
      harness.service.updatePresence({ cursor: { x: 3, y: 3 } });
      expect(socket.sentMessages).toEqual([
        { type: 'presence.update', state: { cursor: { x: 1, y: 1 } } },
      ]);
      harness.clock.advance(100);
      expect(socket.sentMessages).toEqual([
        { type: 'presence.update', state: { cursor: { x: 1, y: 1 } } },
        { type: 'presence.update', state: { cursor: { x: 3, y: 3 } } },
      ]);
      harness.clock.advance(100);
      expect(socket.sentMessages).toHaveLength(2);
    });

    it('refuses an invalid presence state', async () => {
      const harness = setup();
      const socket = await connected(harness);
      expect(harness.service.updatePresence({ editing: 'not-a-uuid' })).toBe(false);
      expect(harness.logs).toEqual(['refused an invalid presence.update']);
      expect(socket.sent).toEqual([]);
    });

    it('sends the latest state once the connection is open and after reconnecting', async () => {
      const harness = setup();
      harness.service.connect(MAP_ID);
      harness.service.updatePresence({ selection: [NODE_ID] });
      const socket = await establish(harness);
      expect(socket.sentMessages).toEqual([
        { type: 'presence.update', state: { selection: [NODE_ID] } },
      ]);
      socket.serverClose(1006);
      harness.clock.advance(500);
      const next = await establish(harness);
      expect(next.sentMessages).toEqual([
        { type: 'presence.update', state: { selection: [NODE_ID] } },
      ]);
    });

    it('waits out a presence rate limit and resends the latest state', async () => {
      const harness = setup();
      const socket = await connected(harness);
      harness.service.updatePresence({ editing: NODE_ID });
      socket.receive({
        type: 'error',
        reason: 'RATE_LIMITED',
        detail: 'Too many presence updates; retry in 0.250 s.',
      });
      harness.clock.advance(249);
      expect(socket.sentMessages).toHaveLength(1);
      harness.clock.advance(1);
      expect(socket.sentMessages).toEqual([
        { type: 'presence.update', state: { editing: NODE_ID } },
        { type: 'presence.update', state: { editing: NODE_ID } },
      ]);
    });

    it('ignores a presence rate limit without a state to resend', async () => {
      const harness = setup();
      const socket = await connected(harness);
      socket.receive({
        type: 'error',
        reason: 'RATE_LIMITED',
        detail: 'Too many presence updates.',
      });
      harness.clock.advance(1000);
      expect(socket.sent).toEqual([]);
    });
  });
});
