import type { SessionChannel, SessionLockManager, SessionMessage } from '../auth/session-sync';

/**
 * In-memory stand-in for the Web Locks API shared by several simulated tabs: one exclusive
 * lock per name, granted in request order.
 */
export class FakeLockManager implements SessionLockManager {
  private readonly tails = new Map<string, Promise<void>>();
  /** Number of tasks that have been granted a lock. */
  grants = 0;

  /** A free lock is granted at once (the task starts synchronously); otherwise in order. */
  request<T>(name: string, task: () => Promise<T>): Promise<T> {
    const tail = this.tails.get(name);
    const run = tail === undefined ? this.start(task) : tail.then(() => this.start(task));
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

  private start<T>(task: () => Promise<T>): Promise<T> {
    this.grants += 1;
    return task();
  }
}

class FakeChannel implements SessionChannel {
  private readonly listeners: ((event: MessageEvent<unknown>) => void)[] = [];
  closed = false;

  constructor(private readonly hub: FakeChannelHub) {}

  postMessage(message: SessionMessage): void {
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

/** In-memory `BroadcastChannel`: a message reaches every other open channel asynchronously. */
export class FakeChannelHub {
  private readonly channels: FakeChannel[] = [];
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
        queueMicrotask(() => {
          channel.receive(data);
        });
      }
    }
  }

  /** Sends raw data as if another tab had posted it. */
  inject(data: unknown): void {
    for (const channel of this.channels) {
      queueMicrotask(() => {
        channel.receive(data);
      });
    }
  }
}
