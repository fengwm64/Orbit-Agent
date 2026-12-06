import { randomUUID } from 'node:crypto';
import type { BrowserObservation } from '../browser/driver.js';
import type { UnifiedObservation } from '../phone-observation/runtime.js';

type BrowserToolObservation = Partial<BrowserObservation> & { image?: VisibleObservation['image'] };

type ContentPart = { type: string; text?: string; mimeType?: string; data?: string };

/** 工作台观察：完整观察 + PNG Base64 截图，不含无障碍树与组件。 */
export interface VisibleObservation {
  id?: string;
  kind?: 'phone' | 'browser';
  url?: string;
  title?: string;
  tab?: string;
  tabs?: BrowserObservation['tabs'];
  dialog?: BrowserObservation['dialog'];
  epoch?: number;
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

/** 从工具事件提取手机或浏览器观察，图像优先来自模型内容，浏览器无图动作可回退到仅供 UI 使用的 previewScreenshot。 */
export function visibleObservation(result: { content?: readonly ContentPart[]; details?: unknown }, source?: { id: string; timestamp: string }): VisibleObservation | undefined {
  const summary = visibleResult(result) as { kind?: string; observation?: BrowserToolObservation; afterObservation?: UnifiedObservation } | null;
  const image = result.content?.find(part => part.type === 'image');
  const preview = (result.details as { previewScreenshot?: BrowserObservation['screenshot'] } | undefined)?.previewScreenshot;
  const screenshot = image?.mimeType && image.data
    ? { mimeType: image.mimeType, data: image.data }
    : preview?.mimeType && preview.base64
      ? { mimeType: preview.mimeType, data: preview.base64 }
      : undefined;
  if (summary?.kind === 'browser_observation' || summary?.kind === 'browser_act') {
    const observation = summary.kind === 'browser_act' ? summary.observation : summary as BrowserToolObservation;
    if (!observation) return undefined;
    const { url, title, tab, tabs, dialog, epoch } = observation;
    const dimensions = observation.image ?? observation.screenshot ?? preview;
    const size = dimensions?.width && dimensions.height
      ? { width: dimensions.width, height: dimensions.height } : { width: 1280, height: 720 };
    return {
      kind: 'browser', observationId: `browser-${epoch ?? 0}-${source?.id ?? randomUUID().slice(0, 8)}`,
      capturedAt: source?.timestamp ?? new Date().toISOString(), screen: size, image: size,
      url, title, tab, tabs, dialog, epoch,
      actionable: false, inputFocusVerified: false, stability: 'unknown',
      screenshotAvailable: Boolean(screenshot), screenshot, summary: [title, url].filter(Boolean).join(' · ') || '浏览器页面',
    };
  }
  const observation = summary?.kind === 'phone_observation' ? summary as UnifiedObservation : summary?.afterObservation;
  if (!observation || typeof observation.observationId !== 'string') return undefined;
  const regions = observation.dynamicRegions;
  const dynamicRegions = Array.isArray(regions) ? regions
    .filter(region => region && [region.left, region.top, region.right, region.bottom].every(Number.isFinite))
    .map(({ left, top, right, bottom }) => ({ left, top, right, bottom })) : undefined;
  return {
    kind: 'phone',
    observationId: observation.observationId,
    capturedAt: observation.capturedAt,
    screen: observation.screen,
    image: observation.image,
    actionable: Boolean(observation.actionable),
    inputFocusVerified: Boolean(observation.inputFocusVerified),
    stability: observation.stability,
    actionError: observation.actionError,
    dynamicRegions,
    screenshotAvailable: Boolean(screenshot),
    summary: observation.summary,
    screenshot,
  };
}
