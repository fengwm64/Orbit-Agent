import { PhoneRequestError } from '@orbit/phone-host';
import { observationResult, modelObservation } from './result.js';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';
import { createPhoneActionTools } from '../tools/phone-actions.js';
import { createPhoneAppTools } from '../tools/phone-apps.js';
import { createPhoneObserveTools } from '../tools/phone-observe.js';
import { ObservationRuntime, ObservationActionError } from './runtime.js';

const actions = new Set(['phone_tap', 'phone_input_text', 'phone_key', 'phone_open_app', 'phone_scroll', 'phone_drag']);
const textOf = (result: { content: ReadonlyArray<{ type: string; text?: string }> }) =>
  result.content.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n');

export function createUnifiedPhoneTools(phone: PhoneActionQueue, observations: ObservationRuntime): ToolDefinition[] {
  const actionTools = [...createPhoneActionTools(phone, observations), ...createPhoneAppTools(phone)];
  return [...createPhoneObserveTools(observations), ...actionTools].map(tool => ({ ...tool,
    async execute(requestId, params, signal, update, context) {
      const afterGesture = ['phone_scroll', 'phone_drag'].includes(tool.name);
      const navigation = ['phone_key', 'phone_open_app'].includes(tool.name);
      let result;
      try { result = await tool.execute(requestId, params, signal, update, context); }
      catch (error) {
        signal?.throwIfAborted();
        const rejected = error instanceof ObservationActionError || error instanceof PhoneRequestError;
        const status = actions.has(tool.name) && !rejected ? 'unknown' : 'rejected';
        const failure = { code: rejected ? error.code : 'phone_action_failed',
          message: error instanceof Error ? error.message : String(error) };
        const stopTask = tool.name === 'phone_observe';
        const text = stopTask ? `观察失败，任务已停止：${failure.code} — ${failure.message}`
          : `${status === 'unknown' ? '动作结果未知' : '动作被拒绝'}：${failure.code} — ${failure.message}`;
        return { isError: true,
          content: [{ type: 'text' as const, text: stopTask ? text
            : `${text}\n${JSON.stringify({ status, dispatchAttempted: status === 'unknown', error: failure })}` }],
          details: { summary: { status, dispatchAttempted: status === 'unknown', error: failure },
            status, dispatchAttempted: status === 'unknown', error: failure, ...(stopTask ? { stopTask } : {}) } };
      }
      if (!actions.has(tool.name)) return result;
      // 动作与观察分别记录，观察失败绝不覆盖动作已执行/未知的事实。
      const outcome = (result.details as { summary?: Record<string, unknown> } | undefined)?.summary ?? {};
      try {
        const captured = await observations.observe(signal, { navigation, afterGesture }), observed = observationResult(captured);
        const hint = captured.observation.actionable ? undefined
          : outcome.dispatchAttempted ? '动作已派发，后观察暂不可操作；请核验，不要重复动作。' : '动作未派发，当前观察不可操作；请根据原因恢复。';
        const text = [textOf(result), JSON.stringify({ status: outcome.status, ...modelObservation(captured.observation) }), ...(hint ? [`提示：${hint}`] : [])]
          .filter(Boolean).join('\n');
        // 后观察只读不代表动作失败；误判会让模型重复点击已完成的动作。
        return { ...result, isError: outcome.status === 'rejected',
          content: [{ type: 'text', text }, ...observed.content.filter(part => part.type === 'image')],
          details: { ...observed.details, summary: { ...outcome, observationStatus: captured.observation.actionable ? 'ready' : 'unavailable',
            afterObservation: captured.observation, ...(hint ? { observationHint: hint } : {}) } } };
      } catch (error) {
        signal?.throwIfAborted();
        const observationError = { code: 'capture_failed', message: error instanceof Error ? error.message : String(error) };
        return { isError: true, details: { ...outcome, observationStatus: 'unavailable', stopTask: true, observationError,
          summary: { ...outcome, observationStatus: 'unavailable', observationError } },
          content: [{ type: 'text', text: `后观察失败，任务已停止：${observationError.message}` }] };
      }
    } }));
}
