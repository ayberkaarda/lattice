import type { SessionChannel, SessionEnvelope, SessionLockManager } from '../auth/session-sync';

/**
 * In-memory stand-in for the Web Locks API shared by several simulated tabs: one exclusive
 * lock per name, granted in request order.
 */
export class FakeLockManager implements SessionLockManager {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly holders = new Map<string, number>();
  private readonly granted = new Map<string, number>();

  /** A free lock is granted at once (the task starts synchronously); otherwise in order. */
  request<T>(name: string, task: () => Promise<T>): Promise<T> {
    const tail = this.tails.get(name);
    const run =
      tail === undefined ? this.start(name, task) : tail.then(() => this.start(name, task));
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(name, settled);
    void settled.then(() => {
      if (this.tails.get(name) === settled) {
        this.tails.delete(name);
      }
    });
    return run;
  }

  held(): Promise<readonly string[]> {
    return Promise.resolve([...this.holders.keys()]);
  }

  /** Number of tasks that have been granted the lock `name`. */
  grantCount(name: string): number {
    return this.granted.get(name) ?? 0;
  }

  private start<T>(name: string, task: () => Promise<T>): Promise<T> {
    this.granted.set(name, this.grantCount(name) + 1);
    this.holders.set(name, (this.holders.get(name) ?? 0) + 1);
    const release = (): void => {
      const count = (this.holders.get(name) ?? 1) - 1;
      if (count === 0) {
        this.holders.delete(name);
      } else {
        this.holders.set(name, count);
      }
    };
    return task().finally(release);
  }
}

class FakeChannel implements SessionChannel {
  private readonly listeners: ((event: MessageEvent<unknown>) => void)[] = [];
  closed = false;

  constructor(private readonly hub: FakeChannelHub) {}

  postMessage(message: SessionEnvelope): void {
    this.hub.deliver(this, structuredClone(message));
  }

  addEventListener(_type: 'message', listener: (event: MessageEvent<unknown>) => void): void {
    this.listeners.push(listener);
  }

  close(): void {
    this.closed = true;
  }

  receive(data: unknown): void {
    if (this.closed) {
      return;
    }
    for (const listener of this.listeners) {
      listener(new MessageEvent('message', { data }));
    }
  }
}

/**
 * In-memory `BroadcastChannel`: a message reaches every other open channel asynchronously.
 * `pause()` holds deliveries back (as a busy receiving tab would) until `resume()`.
 */
export class FakeChannelHub {
  private readonly channels: FakeChannel[] = [];
  private held: (() => void)[] | null = null;
  readonly sent: unknown[] = [];

  open(): SessionChannel {
    const channel = new FakeChannel(this);
    this.channels.push(channel);
    return channel;
  }

  deliver(from: SessionChannel, data: unknown): void {
    this.sent.push(data);
    for (const channel of this.channels) {
      if (channel !== from) {
        this.schedule(() => {
          channel.receive(data);
        });
      }
    }
  }

  /** Sends raw data as if another tab had posted it. */
  inject(data: unknown): void {
    for (const channel of this.channels) {
      this.schedule(() => {
        channel.receive(data);
      });
    }
  }

  /** Holds every delivery back until `resume()`; the messages keep their order. */
  pause(): void {
    this.held ??= [];
  }

  /** Delivers the held messages in order and goes back to normal delivery. */
  resume(): void {
    const held = this.held ?? [];
    this.held = null;
    for (const delivery of held) {
      queueMicrotask(delivery);
    }
  }

  private schedule(delivery: () => void): void {
    if (this.held === null) {
      queueMicrotask(delivery);
    } else {
      this.held.push(delivery);
    }
  }
}
