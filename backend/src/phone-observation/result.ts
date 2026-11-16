import type { ObservationRuntime } from './runtime.js';

export function observationResult(captured: Awaited<ReturnType<ObservationRuntime['observe']>>) {
  const { raw } = captured;
  const image = raw.screenshot ? [{
    type: 'image' as const, mimeType: 'image/png', data: Buffer.from(raw.screenshot.data).toString('base64'),
  }] : [];
  return { content: [{ type: 'text' as const, text: JSON.stringify(modelObservation(captured.observation)) }, ...image], details: {
    summary: captured.observation,
    capture: { timings: raw.timings, screenshot: raw.screenshot && { metadata: raw.screenshot.metadata,
      data: Buffer.from(raw.screenshot.data).toString('base64') } },
  } };
}

export function modelObservation(observation: Awaited<ReturnType<ObservationRuntime['observe']>>['observation']) {
  return observation;
}
