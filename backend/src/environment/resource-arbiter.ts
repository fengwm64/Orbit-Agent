import { randomUUID } from 'node:crypto';
import type { AsyncTaskWaitingResource, ExclusiveResourceFenceState, ExclusiveResourceKind } from '../subagent/types.js';
import type { DualQuotaScheduler } from '../subagent/dual-quota-scheduler.js';

export const exclusiveResources = ['phone', 'browser'] as const;
export type ResourceOwner = NonNullable<ExclusiveResourceFenceState['owner']>;
export interface RemoteRequest {
  resource: ExclusiveResourceKind;
  requestToken: string;
  deadlineAt: number;
  reason: string;
  sessionId?: string;
  remoteId?: string;
  transport?: 'adb' | 'read';
  deviceSerial?: string;
  deviceAddress?: string;
}
export interface RequestJournal {
  requests(): RemoteRequest[];
  writeRequest(request: RemoteRequest): void;
  deleteRequest(token: string): void;
}
interface Waiter {
  owner: ResourceOwner;
  resources: ExclusiveResourceKind[];
  quota?: DualQuotaScheduler;
  signal?: AbortSignal;
  blocked?(state: AsyncTaskWaitingResource | undefined, takeover: boolean): void;
  queuedAt: string;
  cleanupSessionId?: string;
  resolve(lease: ResourceLease): void;
  reject(error: unknown): void;
}
export interface ResourceLease {
  releaseResources(): void;
  release(): void;
}
export type RemoteCheck = (requests: readonly RemoteRequest[], reset: boolean) => Promise<boolean>;

export class ResourceConflict extends Error {}

export class ResourceArbiter {
  private readonly owners = new Map<ExclusiveResourceKind, ResourceOwner>();
  private readonly uncertain = new Map<string, RemoteRequest>();
  private readonly local = new Set<string>();
  private readonly reconciling = new Map<ExclusiveResourceKind, Promise<void>>();
  private readonly listeners = new Set<() => void>();
  private readonly queue: Waiter[] = [];
  private readonly leases = new WeakMap<ResourceLease, { owner: ResourceOwner; held: ExclusiveResourceKind[] }>();
  private draining = false;
  private drainRequested = false;

  constructor(private readonly safetyMarginMs: number, private readonly journal?: RequestJournal,
    private readonly checks?: Partial<Record<ExclusiveResourceKind, RemoteCheck>>) {
    for (const request of journal?.requests() ?? []) {
      this.uncertain.set(request.requestToken, { ...request, reason: 'core_restarted' });
    }
  }

  snapshot(): ExclusiveResourceFenceState[] {
    return exclusiveResources.map(resource => {
      const [latest] = this.fences(resource).sort((a, b) => b.deadlineAt - a.deadlineAt);
      const owner = this.owners.get(resource);
      return { resource, fenced: !!latest, ...(owner ? { owner } : {}),
        ...(latest ? { reason: latest.reason, fencedUntil: new Date(latest.deadlineAt + this.safetyMarginMs).toISOString() } : {}) };
    });
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  schedule(quota: DualQuotaScheduler) {
    quota.onActiveAvailable(() => this.drain());
  }

  acquire(owner: ResourceOwner, resources: ExclusiveResourceKind[], options: {
    quota?: DualQuotaScheduler; signal?: AbortSignal; blocked?: Waiter['blocked']; cleanupSessionId?: string;
  } = {}): Promise<ResourceLease> {
    return new Promise((resolve, reject) => {
      options.signal?.throwIfAborted();
      const waiter: Waiter = { owner, resources: exclusiveResources.filter(kind => resources.includes(kind)), ...options, queuedAt: new Date().toISOString(), resolve, reject };
      const abort = () => {
        this.remove(waiter);
        reject(options.signal!.reason);
        this.drain();
      };
      options.signal?.addEventListener('abort', abort, { once: true });
      waiter.resolve = lease => { options.signal?.removeEventListener('abort', abort); resolve(lease); };
      waiter.reject = error => { options.signal?.removeEventListener('abort', abort); reject(error); };
      this.queue.push(waiter);
      this.drain();
    });
  }

  private remove(waiter: Waiter) {
    const index = this.queue.indexOf(waiter);
    if (index !== -1) this.queue.splice(index, 1);
  }

  tryUpgrade(lease: ResourceLease, resources: ExclusiveResourceKind[]) {
    const current = this.leases.get(lease);
    if (!current || current.held.length) throw new Error('独占资源升级需要有效的空闲租约。');
    const { unavailable } = this.availability(resources);
    if (unavailable || this.queue.some(waiter => waiter.resources.some(kind => resources.includes(kind)))) return false;
    this.grant(current.owner, current.held, resources);
    return true;
  }

  private grant(owner: ResourceOwner, held: ExclusiveResourceKind[], resources: ExclusiveResourceKind[]) {
    held.push(...resources);
    for (const resource of resources) this.owners.set(resource, owner);
    if (resources.length) this.notify();
  }

  private availability(resources: ExclusiveResourceKind[], cleanupSessionId?: string) {
    const snapshots = this.snapshot().filter(state => resources.includes(state.resource));
    const clearingFence = snapshots.some(state => state.resource === 'browser' && state.fenced) && !!cleanupSessionId &&
      this.fences('browser').every(request => request.sessionId === cleanupSessionId && !this.local.has(request.requestToken));
    const fence = snapshots.find(state => state.fenced && !(state.resource === 'browser' && clearingFence));
    const takeover = !fence && snapshots.some(state => state.owner?.kind === 'user_takeover');
    const unavailable = !!fence || snapshots.some(state => state.owner || this.reconciling.has(state.resource));
    return { fence, takeover, unavailable, clearingFence };
  }

  private drain() {
    if (this.draining) {
      this.drainRequested = true;
      return;
    }
    this.draining = true;
    try {
      do {
        this.drainRequested = false;
        const earlier: Waiter[] = [];
        for (const waiter of [...this.queue]) {
          if (!this.queue.includes(waiter)) continue;
          const { fence, takeover, unavailable, clearingFence } = this.availability(waiter.resources, waiter.cleanupSessionId);
          // Cleanup can clear the very fence blocking earlier waiters.
          const overlaps = !clearingFence && earlier.some(previous => this.queue.includes(previous) &&
            previous.resources.some(kind => waiter.resources.includes(kind)));
          const blocked = unavailable || overlaps;
          const active = blocked ? undefined : waiter.quota?.tryActive();
          if (!blocked && (!waiter.quota || active)) {
            this.remove(waiter);
            const held: ExclusiveResourceKind[] = [];
            const releaseResources = () => {
              if (!held.length) return;
              for (const resource of held.splice(0)) this.owners.delete(resource);
              this.changed();
            };
            const lease: ResourceLease = { releaseResources, release: () => {
              if (!this.leases.delete(lease)) return;
              releaseResources();
              active?.();
            } };
            this.leases.set(lease, { owner: waiter.owner, held });
            waiter.resolve(lease);
            this.grant(waiter.owner, held, waiter.resources);
          } else {
            try {
              waiter.blocked?.(blocked || waiter.resources.length ? {
                resources: waiter.resources, reason: fence?.reason ?? (takeover ? 'user_takeover' : blocked ? 'resource_busy' : 'active_capacity'),
                queuedAt: waiter.queuedAt,
                ...(fence ? { fenced: true, fencedUntil: fence.fencedUntil } : {}),
              } : undefined, takeover);
              earlier.push(waiter);
            } catch (error) {
              this.remove(waiter);
              waiter.reject(error);
            }
          }
        }
      } while (this.drainRequested);
    } finally { this.draining = false; }
  }

  async settleChecks() {
    await Promise.allSettled(this.reconciling.values());
  }

  private notify() { for (const listener of this.listeners) listener(); }
  private changed() { this.notify(); this.drain(); }
  private fences(resource: ExclusiveResourceKind) {
    return [...this.uncertain.values()].filter(request => request.resource === resource);
  }

  beginRequest(resource: ExclusiveResourceKind, deadlineAt: number, options: { requestToken?: string; sessionId?: string; signal?: AbortSignal; release?: boolean; transport?: RemoteRequest['transport']; deviceSerial?: string; deviceAddress?: string } = {}) {
    options.signal?.throwIfAborted();
    if (this.fences(resource).some(request => !(options.release && request.sessionId === options.sessionId))) {
      throw new ResourceConflict('资源正在隔离，等待远端确认。');
    }
    const request = { resource, deadlineAt, requestToken: options.requestToken ?? randomUUID(),
      sessionId: options.sessionId, transport: options.transport, deviceSerial: options.deviceSerial,
      deviceAddress: options.deviceAddress, remoteId: undefined as string | undefined, reason: 'remote_result_unknown' };
    this.journal?.writeRequest(request);
    this.local.add(request.requestToken);
    const uncertain = () => {
      if (!this.local.has(request.requestToken) || this.uncertain.has(request.requestToken)) return;
      this.uncertain.set(request.requestToken, request);
      this.changed();
    };
    options.signal?.addEventListener('abort', uncertain, { once: true });
    const settle = (confirmed: boolean) => {
      options.signal?.removeEventListener('abort', uncertain);
      try {
        if (!confirmed) uncertain();
        else this.confirm(request.requestToken);
      } finally { this.local.delete(request.requestToken); }
    };
    return Object.assign(settle, { identify: (id: string) => {
      request.remoteId = id;
      this.journal?.writeRequest(request);
    } });
  }

  confirm(token: string) {
    this.journal?.deleteRequest(token);
    if (this.uncertain.delete(token)) this.changed();
  }

  confirmBrowserRelease(sessionId: string) {
    for (const request of this.fences('browser')) {
      if (request.sessionId === sessionId) this.confirm(request.requestToken);
    }
  }

  private check(resource: ExclusiveResourceKind, reset: boolean) {
    if (this.reconciling.has(resource)) return this.reconciling.get(resource)!;
    const requests = this.fences(resource);
    if (!requests.length) return Promise.resolve();
    if (this.owners.has(resource) || requests.some(request => this.local.has(request.requestToken))) {
      if (reset) throw new ResourceConflict('资源仍有租约或本地请求，请先结束操作及接管。');
      return Promise.resolve();
    }
    const verify = this.checks?.[resource];
    const operation = Promise.resolve().then(async () => {
      const confirmed = await verify?.(requests, reset);
      if (!confirmed) {
        if (reset) throw new ResourceConflict('远端尚未确认资源已空闲。');
        return;
      }
      for (const request of requests) this.confirm(request.requestToken);
    }).finally(() => {
      this.reconciling.delete(resource);
      this.changed();
    });
    this.reconciling.set(resource, operation);
    return operation;
  }

  async cleanupBrowser(owner: ResourceOwner, sessionId: string, cleanup: () => Promise<void>, abandon: () => Promise<void>) {
    if (this.fences('browser').some(request => request.sessionId !== sessionId)) return abandon();
    const controller = new AbortController();
    const lease = await this.acquire(owner, ['browser'], { cleanupSessionId: sessionId, signal: controller.signal,
      blocked: state => {
        if (state?.fenced) controller.abort(new ResourceConflict('浏览器正在隔离。'));
      },
    }).catch(error => {
      if (!controller.signal.aborted) throw error;
    });
    if (!lease) return abandon();
    try { await cleanup(); }
    finally { lease.release(); }
  }

  async reset(resource: ExclusiveResourceKind) {
    // An automatic probe may only observe. Run a fresh invalidation if it leaves a fence.
    await this.reconciling.get(resource)?.catch(() => {});
    await this.check(resource, true);
    return this.snapshot().find(state => state.resource === resource)!;
  }

  async reconcile() {
    await Promise.allSettled(exclusiveResources.map(resource => this.check(resource, false)));
  }
}
