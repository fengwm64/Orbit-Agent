import type { PhoneObservation, FusedCapture } from '@orbit/phone-host';
import { jsonObject } from '../agent/context/evidence.js';

export type DisplayObservation = PhoneObservation & {
  fusion?: { summary: string; sourceMode: string; consistency: string; stability: string; sources: Record<string, string> };
  preview?: { mimeType: string; data: string };
  captureDiagnostics?: { timings?: FusedCapture["timings"]; errors?: FusedCapture["errors"] };
  rawTree?: PhoneObservation;
};

/** 只从工具诊断详情读取结构与原文；模型工具结果仅包含截图。 */
export function toolObservation(result: { content: { type: string; text?: string }[]; details?: unknown }): DisplayObservation | undefined {
  const summary = (result.details as { summary?: Record<string, any> } | undefined)?.summary;
  const candidates: (Record<string, any> | undefined)[] = [summary,
    ...result.content.filter(part => part.type === 'text' && part.text).map(part => jsonObject(part.text!))];
  for (const value of candidates) {
    const observation = value?.kind === 'phone_observation' || Array.isArray(value?.nodes) ? value : value?.afterObservation;
    if (observation?.kind === 'phone_observation' && Array.isArray(observation.components)) {
      const capture = (result.details as { capture?: DisplayObservation["captureDiagnostics"] & { tree?: PhoneObservation; screenshot?: { metadata: { mimeType: string }; data: string } } } | undefined)?.capture;
      return { ...observation, snapshotId: observation.observationId, capturedAt: observation.capturedAt,
        appName: observation.app?.appName, packageName: observation.app?.packageName,
        fusion: { summary: observation.summary, sourceMode: observation.sourceMode, consistency: observation.consistency, stability: observation.stability, sources: observation.sources },
        nodes: observation.components.map((component: { id: string; label: string; actionable?: boolean; password?: boolean }) => ({ ...component,
          nodeId: component.id, text: component.label, className: 'Component', enabled: component.actionable === true, parentId: null,
          resourceId: null, description: null, password: component.password === true, checkable: false, checked: false })),
        preview: capture?.screenshot ? { mimeType: capture.screenshot.metadata.mimeType, data: capture.screenshot.data } : undefined,
        captureDiagnostics: capture && { timings: capture.timings, errors: capture.errors },
        rawTree: capture?.tree,
      };
    }
    if (Array.isArray(observation?.nodes) && observation.screen?.width > 0 && observation.screen?.height > 0 && typeof observation.snapshotId === 'string') return observation;
  }
}
