import type { ObservationRuntime } from './runtime.js';
import type { UnifiedObservation } from './runtime.js';

/** 模型可见的观察：只保留动作决策需要的标识、尺寸与状态，其余字段留在 details。 */
export function modelObservation(observation: UnifiedObservation) {
  return {
    observationId: observation.observationId, image: observation.image,
    actionable: observation.actionable, inputFocusVerified: observation.inputFocusVerified,
    stability: observation.stability,
    ...(observation.actionError ? { actionError: observation.actionError } : {}),
  };
}

export function observationResult(captured: Awaited<ReturnType<ObservationRuntime['observe']>>) {
  const { raw, observation } = captured;
  const image = raw.screenshot ? [{
    type: 'image' as const, mimeType: 'image/png', data: Buffer.from(raw.screenshot.data).toString('base64'),
  }] : [];
  return { content: [{ type: 'text' as const, text: JSON.stringify(modelObservation(observation)) }, ...image], details: {
    summary: observation,
    capture: { timings: raw.timings, screenshot: raw.screenshot && { metadata: raw.screenshot.metadata,
      data: Buffer.from(raw.screenshot.data).toString('base64') } },
  } };
}
