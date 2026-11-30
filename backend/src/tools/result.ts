import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { UnifiedObservation } from '../phone-observation/runtime.js';

export type ToolResult = Awaited<ReturnType<ToolDefinition['execute']>>;
export type ToolContent = ToolResult['content'];
export interface ResultDetails { summary?: Record<string, unknown>; [key: string]: unknown }

export function detailsOf(result: object): ResultDetails {
  return ((result as { details?: unknown }).details ?? {}) as ResultDetails;
}
export function summaryOf(result: object): Record<string, unknown> {
  return detailsOf(result).summary ?? {};
}
/**
 * 屏幕观察统一识别：手机观察（kind='phone_observation'，或动作结果的
 * afterObservation）、浏览器观察（kind='browser_observation'）与 browser_act
 * 的嵌套观察（summary.observation）都算「被投影裁剪的屏幕观察」。
 * 上下文投影用它判定当前观察；手机侧专用语义仍走 observationOf。
 */
export function screenObservationOf(result: object): Record<string, unknown> | undefined {
  const summary = summaryOf(result);
  if (summary.kind === 'phone_observation' || summary.kind === 'browser_observation') return summary;
  if (summary.kind === 'browser_act' && summary.observation && typeof summary.observation === 'object')
    return summary.observation as Record<string, unknown>;
  // afterObservation 兜底要求 observationId（生产唯一生产者 withObservation 恒带），
  // 防止未来新生产点把任意对象误判为屏幕观察（P0 复判 R2.3 记录项）。
  const after = summary.afterObservation;
  return after && typeof after === 'object' && typeof (after as Record<string, unknown>).observationId === 'string'
    ? after as Record<string, unknown> : undefined;
}

/** 手机侧既有调用方专用：只认手机观察（phone_observe 正文与动作 afterObservation）。 */
export function observationOf(result: object): UnifiedObservation | undefined {
  const observation = screenObservationOf(result);
  return observation?.kind === 'phone_observation' ? observation as unknown as UnifiedObservation : undefined;
}

/** 模型只读紧凑纯文本；截图与完整设备事实分别由 content image 和 details 承载。 */
export function observationText(observation: UnifiedObservation): string {
  return [
    `观察：${observation.observationId}`,
    `截图尺寸：${observation.image.width} × ${observation.image.height}`,
    `稳定性：${observation.stability}`,
    `可操作：${observation.actionable ? '是' : '否'}`,
    `输入焦点已核验：${observation.inputFocusVerified ? '是' : '否'}`,
    ...(observation.stability === 'unsettled' && observation.actionable ? ['提示：截图未收敛，画面可能仍在变化、坐标可能已失效；优先点静止区域，下次动作前请重新观察确认。'] : []),
    ...(observation.actionError ? [`不可操作：${observation.actionError.code} — ${observation.actionError.message}`] : []),
  ].join('\n');
}

export function withObservation(result: ToolResult, observed: ToolResult, prefix?: string): ToolResult {
  const observation = observationOf(observed);
  if (!observation) throw new Error('后观察结果缺少结构化观察。');
  return { ...result,
    content: [{ type: 'text' as const,
      text: [...(prefix ? [prefix] : []), observationText(observation)].join('\n') },
      ...observed.content.filter(part => part.type === 'image')],
    details: { ...detailsOf(observed), summary: { ...summaryOf(result), afterObservation: observation } } };
}
