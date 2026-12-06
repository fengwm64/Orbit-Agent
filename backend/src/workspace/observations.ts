import type { VisibleObservation } from '../diagnostics/tool-observation.js';
import { redactTrace } from '../trace/trace-data.js';

export type ObservationReference = Pick<VisibleObservation,
  'kind' | 'observationId' | 'capturedAt' | 'screen' | 'image' | 'screenshotAvailable' | 'url' | 'title' | 'tab' | 'tabs' | 'dialog' | 'epoch'> & { id: string };

export function observationReference(id: string, snapshot: VisibleObservation): ObservationReference {
  const { kind, observationId, capturedAt, screen, image, screenshotAvailable, url, title, tab, tabs, dialog, epoch } = snapshot;
  return { id, kind, observationId, capturedAt, screen, image, screenshotAvailable,
    ...(kind === 'browser' ? { url, title, tab, tabs, dialog, epoch } : {}) };
}

export class ObservationStore {
  private readonly snapshots = new Map<string, VisibleObservation>();
  constructor(private readonly capacity: number, private readonly secrets: readonly string[]) {}

  add(id: string, observation: VisibleObservation): ObservationReference {
    const snapshot = redactTrace({ ...observation, id }, this.secrets);
    this.snapshots.delete(id);
    this.snapshots.set(id, snapshot);
    if (this.snapshots.size > this.capacity) this.snapshots.delete(this.snapshots.keys().next().value!);
    return observationReference(id, snapshot);
  }

  get(id: string): VisibleObservation | undefined {
    const cached = this.snapshots.get(id);
    if (cached) {
      this.snapshots.delete(id);
      this.snapshots.set(id, cached);
    }
    return cached;
  }

  retain(ids: ReadonlySet<string>) {
    for (const id of this.snapshots.keys()) if (!ids.has(id)) this.snapshots.delete(id);
  }

  clear() { this.snapshots.clear(); }
}
