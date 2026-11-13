import type { VisibleObservation } from '../diagnostics/tool-observation.js';

/** 有界的模型可见观察缓存；事件只保留引用，查看旧观察不触发手机操作。 */
export class ObservationStore {
  private readonly snapshots = new Map<string, VisibleObservation>();
  constructor(private readonly capacity: number, private readonly secrets: string[]) {}

  add(id: string, observation: VisibleObservation) {
    let serialized = JSON.stringify({ ...observation, id });
    for (const secret of this.secrets) if (secret) serialized = serialized.split(secret).join('[REDACTED]');
    const snapshot: VisibleObservation = JSON.parse(serialized);
    this.snapshots.set(id, snapshot);
    if (this.snapshots.size > this.capacity) this.snapshots.delete(this.snapshots.keys().next().value!);
    return { id, observationId: snapshot.observationId, capturedAt: snapshot.capturedAt,
      appName: snapshot.appName, packageName: snapshot.packageName, screen: snapshot.screen, image: snapshot.image };
  }
  get(id: string) { return this.snapshots.get(id); }
  retain(ids: ReadonlySet<string>) {
    for (const id of this.snapshots.keys()) if (!ids.has(id)) this.snapshots.delete(id);
  }
  clear() { this.snapshots.clear(); }
}
