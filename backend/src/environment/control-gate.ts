export type ControllableEnvironment = 'browser' | 'phone';

export interface EnvironmentControlEntry {
  environment: ControllableEnvironment;
  owner: 'agent' | 'user';
  acquiredAt?: string;
  pausedAgent: boolean;
}

export type EnvironmentControlSnapshot = Record<ControllableEnvironment, EnvironmentControlEntry>;

type ControlChange = { environment: ControllableEnvironment; entry: EnvironmentControlEntry; snapshot: EnvironmentControlSnapshot };
type Waiter = { settle(error?: { reason: unknown }): void };

export class EnvironmentControlGate {
  private readonly entries: EnvironmentControlSnapshot = {
    browser: { environment: 'browser', owner: 'agent', pausedAgent: false },
    phone: { environment: 'phone', owner: 'agent', pausedAgent: false },
  };
  private readonly acquisitions: Partial<Record<ControllableEnvironment, Promise<EnvironmentControlSnapshot>>> = {};
  private readonly waiters = { browser: new Set<Waiter>(), phone: new Set<Waiter>() };
  private readonly listeners = new Set<(change: ControlChange) => void>();
  private disposed = false;

  snapshot(): EnvironmentControlSnapshot {
    return { browser: { ...this.entries.browser }, phone: { ...this.entries.phone } };
  }

  owner(environment: ControllableEnvironment) { return this.entries[environment].owner; }

  isUserControlling(environment: ControllableEnvironment) { return this.owner(environment) === 'user'; }

  subscribe(listener: (change: ControlChange) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async acquire(environment: ControllableEnvironment, options?: { waitInFlight?: () => Promise<void> }): Promise<EnvironmentControlSnapshot> {
    if (this.disposed) throw new Error('环境控制已关闭。');
    const entry = this.entries[environment];
    if (entry.owner === 'user') return this.acquisitions[environment] ?? this.snapshot();

    entry.owner = 'user';
    const acquisition = Promise.resolve().then(async () => {
      try {
        if (this.acquisitions[environment] !== acquisition) return this.snapshot();
        await options?.waitInFlight?.();
      } catch (error) {
        if (this.acquisitions[environment] === acquisition) this.release(environment);
        throw error;
      }
      if (this.disposed) throw new Error('环境控制已关闭。');
      if (this.acquisitions[environment] === acquisition) {
        delete this.acquisitions[environment];
        entry.acquiredAt = new Date().toISOString();
        this.notify(environment);
      }
      return this.snapshot();
    });
    this.acquisitions[environment] = acquisition;
    this.notify(environment);
    return acquisition;
  }

  release(environment: ControllableEnvironment, options?: { onRelease?: () => void }): EnvironmentControlSnapshot {
    const entry = this.entries[environment];
    if (entry.owner === 'agent') return this.snapshot();
    delete this.acquisitions[environment];
    entry.owner = 'agent';
    delete entry.acquiredAt;
    entry.pausedAgent = false;
    try {
      options?.onRelease?.();
    } finally {
      for (const waiter of this.waiters[environment]) waiter.settle();
      this.notify(environment);
    }
    return this.snapshot();
  }

  async waitForAgent(environment: ControllableEnvironment, signal?: AbortSignal): Promise<{ tookOver: boolean }> {
    signal?.throwIfAborted();
    if (this.disposed) throw new Error('环境控制已关闭。');
    if (!this.isUserControlling(environment)) return { tookOver: false };

    const entry = this.entries[environment];
    const waiters = this.waiters[environment];
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        waiter.settle({ reason: signal!.reason });
        if (!waiters.size && entry.pausedAgent) {
          entry.pausedAgent = false;
          this.notify(environment);
        }
      };
      const waiter: Waiter = {
        settle(error) {
          waiters.delete(waiter);
          signal?.removeEventListener('abort', onAbort);
          if (error) reject(error.reason);
          else resolve({ tookOver: true });
        },
      };
      waiters.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (!entry.pausedAgent) {
        entry.pausedAgent = true;
        this.notify(environment);
      }
    });
  }

  /** 检查与启动在同一轮同步执行，避免等待期间再次接管后仍启动工具。 */
  async runForAgent<T>(environment: ControllableEnvironment, signal: AbortSignal | undefined, run: (tookOver: boolean) => T | Promise<T>): Promise<T> {
    let tookOver = false;
    do {
      const waited = await this.waitForAgent(environment, signal);
      tookOver ||= waited.tookOver;
    } while (this.isUserControlling(environment));
    signal?.throwIfAborted();
    if (this.disposed) throw new Error('环境控制已关闭。');
    return run(tookOver);
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    for (const environment of ['browser', 'phone'] as const) {
      this.entries[environment].pausedAgent = false;
      for (const waiter of this.waiters[environment]) waiter.settle({ reason: new Error('环境控制已关闭。') });
    }
  }

  private notify(environment: ControllableEnvironment): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener({ environment, entry: snapshot[environment], snapshot });
  }
}
