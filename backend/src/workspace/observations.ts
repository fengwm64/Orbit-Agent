import type { DisplayObservation as PhoneObservation } from '../diagnostics/tool-observation.js';

/** 独立、有界的显示快照缓存；事件只保留引用，查看旧快照不触发手机操作。 */
export class ObservationStore {
  private readonly snapshots = new Map<string, PhoneObservation>();
  constructor(private readonly capacity: number, private readonly secrets: string[]) {}

  add(id: string, observation: PhoneObservation) {
    const rawTree = observation.rawTree && { ...observation.rawTree, nodes: observation.rawTree.nodes.map(node => node.password ? { ...node, text: null, description: null, hint: null } : node) };
    const display = { ...observation, rawTree, nodes: observation.nodes.map(node => node.password
      ? { ...node, text: null, description: null, hint: null } : node) };
    let serialized = JSON.stringify(display);
    for (const secret of this.secrets) if (secret) serialized = serialized.split(secret).join('[REDACTED]');
    const snapshot: PhoneObservation = JSON.parse(serialized);
    this.snapshots.set(id, snapshot);
    if (this.snapshots.size > this.capacity) this.snapshots.delete(this.snapshots.keys().next().value!);
    return { id, snapshotId: snapshot.snapshotId, capturedAt: snapshot.capturedAt,
      appName: snapshot.appName, packageName: snapshot.packageName, screen: snapshot.screen, nodes: snapshot.nodes.length };
  }
  get(id: string) { return this.snapshots.get(id); }
  retain(ids: ReadonlySet<string>) {
    for (const id of this.snapshots.keys()) if (!ids.has(id)) this.snapshots.delete(id);
  }
  clear() { this.snapshots.clear(); }
}
