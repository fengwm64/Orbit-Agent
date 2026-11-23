import type { ObservationRuntime } from './runtime.js';
import { observationText } from '../tools/result.js';

export function observationResult(captured: Awaited<ReturnType<ObservationRuntime['observe']>>) {
  const { raw, observation } = captured;
  const image = raw.screenshot ? [{
    type: 'image' as const, mimeType: 'image/png', data: Buffer.from(raw.screenshot.data).toString('base64'),
  }] : [];
  return { content: [{ type: 'text' as const, text: observationText(observation) }, ...image], details: {
    summary: observation,
    capture: { timings: raw.timings, screenshot: raw.screenshot && { metadata: raw.screenshot.metadata,
      data: Buffer.from(raw.screenshot.data).toString('base64') } },
  } };
}
