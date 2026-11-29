import type { SocketClock, WebSocketFactory, WebSocketLike } from '../ws/map-socket-env';

/** An in-memory socket: tests push server frames and read what the client sent. */
export class FakeWebSocket implements WebSocketLike {
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly sent: string[] = [];
  closedWith: number | null = null;
  /** When set, `send` throws it (a socket that broke mid-send). */
  failSend: Error | null = null;

  constructor(readonly url: string) {}

  /** Frames the client sent, parsed. */
  get sentMessages(): unknown[] {
    return this.sent.map((frame) => JSON.parse(frame) as unknown);
  }

  send(data: string): void {
    if (this.failSend !== null) {
      throw this.failSend;
    }
    this.sent.push(data);
  }

  close(code = 1000): void {
    this.closedWith = code;
  }

  /** The server accepted the transport. */
  open(): void {
    this.onopen?.(new Event('open'));
  }

  /** Delivers one server frame; objects are serialized, strings are sent as they are. */
  receive(frame: unknown): void {
    const data = typeof frame === 'string' ? frame : JSON.stringify(frame);
    this.onmessage?.(new MessageEvent('message', { data }));
  }

  /** Delivers a raw frame payload (for example a binary one). */
  receiveRaw(data: unknown): void {
    this.onmessage?.(new MessageEvent('message', { data }));
  }

  /** The server (or the network) closed the connection. */
  serverClose(code: number): void {
    this.onerror?.(new Event('error'));
    this.onclose?.(new CloseEvent('close', { code }));
  }
}

/** Records every socket a client opens. */
export class FakeWebSocketServer {
  readonly sockets: FakeWebSocket[] = [];
  /** When set, the next socket creation throws it (for example a blocked URL). */
  failNext: Error | null = null;

  readonly factory: WebSocketFactory = (url) => {
    const failure = this.failNext;
    if (failure !== null) {
      this.failNext = null;
      throw failure;
    }
    const socket = new FakeWebSocket(url);
    this.sockets.push(socket);
    return socket;
  };

  /** The most recently opened socket. */
  get last(): FakeWebSocket {
    const socket = this.sockets.at(-1);
    if (socket === undefined) {
      throw new Error('No socket has been opened.');
    }
    return socket;
  }
}

interface Scheduled {
  readonly id: number;
  readonly at: number;
  readonly callback: () => void;
}

/** A manual clock: timers run only when the test advances time. */
export class ManualClock implements SocketClock {
  private time = 0;
  private nextId = 1;
  private scheduled: Scheduled[] = [];
  /** Value returned by `random()`. */
  randomValue = 0.5;

  setTimeout(callback: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.scheduled.push({ id, at: this.time + Math.max(0, ms), callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.scheduled = this.scheduled.filter((entry) => entry.id !== handle);
  }

  now(): number {
    return this.time;
  }

  random(): number {
    return this.randomValue;
  }

  /** Number of timers waiting to run. */
  get pending(): number {
    return this.scheduled.length;
  }

  /** Delay until the next timer, or null when none is scheduled. */
  get nextDelay(): number | null {
    const next = this.earliest();
    return next === undefined ? null : next.at - this.time;
  }

  /** Moves time forward by `ms`, running every timer that falls due, in order. */
  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      const next = this.earliest();
      if (next === undefined || next.at > target) {
        break;
      }
      this.scheduled = this.scheduled.filter((entry) => entry.id !== next.id);
      this.time = next.at;
      next.callback();
    }
    this.time = target;
  }

  private earliest(): Scheduled | undefined {
    let found: Scheduled | undefined;
    for (const entry of this.scheduled) {
      if (
        found === undefined ||
        entry.at < found.at ||
        (entry.at === found.at && entry.id < found.id)
      ) {
        found = entry;
      }
    }
    return found;
  }
}
