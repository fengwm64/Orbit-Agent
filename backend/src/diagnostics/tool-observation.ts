type ContentPart = { type: string; text?: string; mimeType?: string; data?: string };

/** 工作台观察：完整观察 + PNG Base64 截图，不含无障碍树与组件。 */
export interface VisibleObservation {
  id?: string;
  observationId: string;
  capturedAt: string;
  screen: { width: number; height: number; rotation?: number };
  image: { width: number; height: number };
  actionable: boolean;
  inputFocusVerified: boolean;
  stability: string;
  actionError?: { code: string; message: string };
  dynamicRegions?: { left: number; top: number; right: number; bottom: number }[];
  screenshotAvailable: boolean;
  summary: string;
  screenshot?: { mimeType: string; data: string };
}

/** 工作台与诊断读取宿主 details 的完整结果；模型 content 只保留高信号字段。 */
export function visibleResult(result: { content?: readonly ContentPart[]; details?: unknown }): unknown {
  return (result.details as { summary?: unknown } | undefined)?.summary ?? null;
}

/** 从 details.summary 提取观察：phone_observe 的正文，或动作结果的 afterObservation。 */
export function visibleObservation(result: { content?: readonly ContentPart[]; details?: unknown }): VisibleObservation | undefined {
  const summary = (result.details as { summary?: Record<string, any> } | undefined)?.summary;
  const observation = (summary?.kind === 'phone_observation' ? summary : summary?.afterObservation) as Record<string, any> | undefined;
  if (!observation || typeof observation.observationId !== 'string') return undefined;
  const image = result.content?.find(part => part.type === 'image');
  const bounds = (value: unknown) =>
    Array.isArray(value) ? value.filter(item => ['left', 'top', 'right', 'bottom'].every(key => Number.isFinite(item?.[key])))
      .map(item => ({ left: Number(item.left), top: Number(item.top), right: Number(item.right), bottom: Number(item.bottom) })) : undefined;
  return {
    observationId: observation.observationId,
    capturedAt: observation.capturedAt,
    screen: observation.screen,
    image: observation.image,
    actionable: Boolean(observation.actionable),
    inputFocusVerified: Boolean(observation.inputFocusVerified),
    stability: observation.stability,
    actionError: observation.actionError,
    dynamicRegions: bounds(observation.dynamicRegions),
    screenshotAvailable: Boolean(observation.screenshotAvailable),
    summary: observation.summary,
    screenshot: image?.mimeType && image.data ? { mimeType: image.mimeType, data: image.data } : undefined,
  };
}
