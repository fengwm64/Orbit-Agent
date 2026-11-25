import { PhoneRequestError } from '@orbit/phone-host';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { ObservationRuntime } from '../phone-observation/runtime.js';
import { ObservationActionError } from '../phone-observation/runtime.js';
import { observationResult } from '../phone-observation/result.js';
import { actionOutcomeText } from './phone-action-result.js';
import { summaryOf, withObservation, type ToolResult } from './result.js';

/** 手机动作：设备派发失败区分 rejected/unknown；后观察不可操作不抹掉动作事实。 */
export interface ActionObservation { kind: 'action'; navigation?: boolean; afterGesture?: boolean }
/** 观察工具自身失败即停止任务，不再追加后观察。 */
export interface ObserveObservation { kind: 'observe' }
export type ObservationPolicy = ActionObservation | ObserveObservation;

export type ObserveCapture = Awaited<ReturnType<ObservationRuntime['observe']>>;
/** 观察通道；返回 undefined 表示本会话尚未使用手机（懒加载），不追加后观察，也不触发设备连接。 */
export type Observe = (signal?: AbortSignal, options?: { navigation?: boolean; afterGesture?: boolean }) =>
  Promise<ObserveCapture | undefined>;

function observationFailure(result: ToolResult, error: unknown) {
  const observationError = { code: 'capture_failed', message: error instanceof Error ? error.message : String(error) };
  const summary = { ...summaryOf(result), observationStatus: 'unavailable', observationError };
  return { ...result, isError: true,
    details: { ...summary, stopTask: true, observationError, summary },
    content: [{ type: 'text' as const, text: `后观察失败，任务已停止：${observationError.message}` }] };
}

/** 唯一的工具编排横切：执行、失败分类、后观察与 stopTask。声明在 tools/*.ts，装配只调用这里。 */
export function withObservationPolicy(tool: ToolDefinition, policy: ObservationPolicy, observe: Observe): ToolDefinition {
  return { ...tool, async execute(requestId, params, signal, update, context) {
    let result;
    try { result = await tool.execute(requestId, params, signal, update, context); }
    catch (error) {
      signal?.throwIfAborted();
      const rejected = error instanceof ObservationActionError || error instanceof PhoneRequestError;
      const status = policy.kind === 'action' && !rejected ? 'unknown' : 'rejected';
      const failure = { code: rejected && typeof error.code === 'string' ? error.code : 'phone_action_failed',
        message: error instanceof Error ? error.message : String(error) };
      const text = policy.kind === 'observe' ? `观察失败，任务已停止：${failure.code} — ${failure.message}`
        : actionOutcomeText({ status, dispatchAttempted: status === 'unknown', error: failure });
      return { isError: true, content: [{ type: 'text' as const, text }],
        details: { summary: { status, dispatchAttempted: status === 'unknown', error: failure },
          status, dispatchAttempted: status === 'unknown', error: failure,
          ...(policy.kind === 'observe' ? { stopTask: true } : {}) } };
    }
    if (policy.kind === 'observe') return result;
    try {
      const captured = await observe(signal, { navigation: policy.navigation, afterGesture: policy.afterGesture });
      if (!captured) return result;
      const text = result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
      return withObservation({ ...result, isError: summaryOf(result).status === 'rejected', content: [] },
        observationResult(captured), text);
    } catch (error) {
      signal?.throwIfAborted();
      return observationFailure(result, error);
    }
  } };
}
