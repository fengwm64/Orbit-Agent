import { jsonObject } from '../agent/context/evidence.js';

type ContentPart = { type: string; text?: string; mimeType?: string; data?: string };

/** 模型实际收到的观察：精简元数据 + PNG Base64 截图，不含无障碍树与组件。 */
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

/** 工作台只呈现模型 content 里的结果，不读取 details 诊断树。 */
export function visibleResult(result: { content?: readonly ContentPart[]; details?: unknown }): unknown {
  const text = result.content?.find(part => part.type === 'text');
  return (text?.text ? jsonObject(text.text) : undefined) ?? result.content ?? null;
}

/** 从模型可见结果里提取观察：phone_observe 的正文，或动作结果的 afterObservation。 */
export function visibleObservation(result: { content?: readonly ContentPart[]; details?: unknown }): VisibleObservation | undefined {
  const text = result.content?.find(part => part.type === 'text');
  const value = text?.text ? jsonObject(text.text) : undefined;
  const observation = (value?.kind === 'phone_observation' ? value : value?.afterObservation) as Record<string, any> | undefined;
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
