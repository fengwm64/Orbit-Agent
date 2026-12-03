import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { VisibleObservation } from '../diagnostics/tool-observation.js';

export type ObservationReference = Pick<VisibleObservation,
  'kind' | 'observationId' | 'capturedAt' | 'screen' | 'image' | 'screenshotAvailable' | 'url' | 'title' | 'tab' | 'tabs' | 'dialog' | 'epoch'> & { id: string };

/** 内存缓存有界；工作台传入目录后，完整观察在磁盘保留并按需读取。 */
export class ObservationStore {
  private readonly snapshots = new Map<string, VisibleObservation>();
  constructor(private readonly capacity: number, private readonly secrets: string[], private readonly directory?: string) {
    if (directory) mkdirSync(directory, { recursive: true });
  }

  add(id: string, observation: VisibleObservation): ObservationReference {
    let serialized = JSON.stringify({ ...observation, id });
    for (const secret of this.secrets) if (secret) serialized = serialized.split(secret).join('[REDACTED]');
    const snapshot: VisibleObservation = JSON.parse(serialized);
    if (this.directory) writeFileSync(this.path(id), `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
    this.snapshots.set(id, snapshot);
    if (this.snapshots.size > this.capacity) this.snapshots.delete(this.snapshots.keys().next().value!);
    const { kind, observationId, capturedAt, screen, image, screenshotAvailable, url, title, tab, tabs, dialog, epoch } = snapshot;
    return { id, kind, observationId, capturedAt, screen, image, screenshotAvailable,
      ...(kind === 'browser' ? { url, title, tab, tabs, dialog, epoch } : {}) };
  }
  get(id: string): VisibleObservation | undefined {
    const cached = this.snapshots.get(id);
    if (cached) return cached;
    if (!this.directory || !existsSync(this.path(id))) return undefined;
    const snapshot = JSON.parse(readFileSync(this.path(id), 'utf8')) as VisibleObservation;
    this.snapshots.set(id, snapshot);
    if (this.snapshots.size > this.capacity) this.snapshots.delete(this.snapshots.keys().next().value!);
    return snapshot;
  }
  retain(ids: ReadonlySet<string>) {
    for (const id of this.snapshots.keys()) if (!ids.has(id)) this.snapshots.delete(id);
  }
  clear() { this.snapshots.clear(); }
  private path(id: string) { return join(this.directory!, `${encodeURIComponent(id)}.json`); }
}
