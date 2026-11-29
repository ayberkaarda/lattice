import type {
  SessionChannel,
  SessionEnvelope,
  SessionLockManager,
  SessionLockOptions,
} from '../auth/session-sync';

/**
 * In-memory stand-in for the Web Locks API shared by several simulated tabs: exclusive locks
 * are granted per name in request order, shared locks at once. `client()` gives one tab a view
 * whose snapshots can be held back, to model the asynchronous `navigator.locks.query()`.
 */
export class FakeLockManager implements SessionLockManager {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly holders = new Map<string, number>();
  private readonly granted = new Map<string, number>();

  /** A free lock is granted at once (the task starts synchronously); otherwise in order. */
  request<T>(name: string, task: () => Promise<T>, options?: SessionLockOptions): Promise<T> {
    if (options?.mode === 'shared') {
      return this.start(name, task);
    }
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

  /** A view of these locks for one tab, whose snapshots can be deferred on their own. */
  client(): FakeLockClient {
    return new FakeLockClient(this);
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

/** One tab's access to a shared `FakeLockManager`, with its own deferred snapshots. */
export class FakeLockClient implements SessionLockManager {
  private readonly deferred: Promise<void>[] = [];

  constructor(private readonly manager: FakeLockManager) {}

  request<T>(name: string, task: () => Promise<T>, options?: SessionLockOptions): Promise<T> {
    return this.manager.request(name, task, options);
  }

  held(): Promise<readonly string[]> {
    const gate = this.deferred.shift();
    return gate === undefined ? this.manager.held() : gate.then(() => this.manager.held());
  }

  /** Holds this tab's next snapshot back until the returned function is called. */
  deferNextSnapshot(): () => void {
    let release: () => void = () => undefined;
    this.deferred.push(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    return () => {
      release();
    };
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
 * `pause()` holds every delivery back until `resume()`; `pauseDeliveriesTo(index)` does the
 * same for one recipient only (channels are numbered in the order they were opened, and the
 * pause may be set before that channel exists), as a busy or frozen tab would.
 */
export class FakeChannelHub {
  private readonly channels: FakeChannel[] = [];
  private held: (() => void)[] | null = null;
  private readonly heldFor = new Map<number, (() => void)[]>();
  readonly sent: unknown[] = [];

  open(): SessionChannel {
    const channel = new FakeChannel(this);
    this.channels.push(channel);
    return channel;
  }

  deliver(from: SessionChannel, data: unknown): void {
    this.sent.push(data);
    this.channels.forEach((channel, index) => {
      if (channel !== from) {
        this.schedule(index, () => {
          channel.receive(data);
        });
      }
    });
  }

  /** Sends raw data as if another tab had posted it. */
  inject(data: unknown): void {
    this.channels.forEach((channel, index) => {
      this.schedule(index, () => {
        channel.receive(data);
      });
    });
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

  /** Holds back the deliveries to the `index`-th opened channel until `resumeDeliveriesTo`. */
  pauseDeliveriesTo(index: number): void {
    if (!this.heldFor.has(index)) {
      this.heldFor.set(index, []);
    }
  }

  /** Delivers what was held for the `index`-th channel, in order, and stops holding. */
  resumeDeliveriesTo(index: number): void {
    const held = this.heldFor.get(index) ?? [];
    this.heldFor.delete(index);
    for (const delivery of held) {
      queueMicrotask(delivery);
    }
  }

  private schedule(index: number, delivery: () => void): void {
    const forRecipient = this.heldFor.get(index);
    if (this.held !== null) {
      this.held.push(delivery);
    } else if (forRecipient !== undefined) {
      forRecipient.push(delivery);
    } else {
      queueMicrotask(delivery);
    }
  }
}
