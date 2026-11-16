import { PhoneRequestError } from '@orbit/phone-host';
import { observationResult, modelObservation } from './result.js';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';
import { createPhoneActionTools } from '../tools/phone-actions.js';
import { createPhoneAppTools } from '../tools/phone-apps.js';
import { createPhoneObserveTools } from '../tools/phone-observe.js';
import { ObservationRuntime, ObservationActionError } from './runtime.js';

const actions = new Set(['phone_tap', 'phone_input_text', 'phone_key', 'phone_open_app', 'phone_swipe', 'phone_drag']);

export function createUnifiedPhoneTools(phone: PhoneActionQueue, observations: ObservationRuntime): ToolDefinition[] {
  const actionTools = [...createPhoneActionTools(phone, observations), ...createPhoneAppTools(phone, observations)];
  return [...createPhoneObserveTools(observations), ...actionTools].map(tool => ({ ...tool,
    async execute(requestId, params, signal, update, context) {
      const afterGesture = ['phone_swipe', 'phone_drag'].includes(tool.name);
      const navigation = ['phone_key', 'phone_open_app'].includes(tool.name);
      let result;
      try { result = await tool.execute(requestId, params, signal, update, context); }
      catch (error) {
        signal?.throwIfAborted();
        const rejected = error instanceof ObservationActionError || error instanceof PhoneRequestError;
        result = { isError: true, details: {}, content: [{ type: 'text' as const, text: JSON.stringify({ error: {
          code: rejected ? error.code : 'phone_action_failed', message: error instanceof Error ? error.message : String(error) },
          status: actions.has(tool.name) && !rejected ? 'unknown' : 'rejected', dispatchAttempted: actions.has(tool.name) && !rejected,
          ...(tool.name === 'phone_observe' ? { stopTask: true } : {}) }) }] };
      }
      if (!actions.has(tool.name)) return result;
      // 动作与观察分别记录，观察失败绝不覆盖动作已执行/未知的事实。
      const original = result.content.filter(part => part.type === 'text').map(part => JSON.parse(part.text));
      const action = original[0] ?? {};
      const outcome = action;
      try {
        const captured = await observations.observe(signal, { navigation, afterGesture }), observed = observationResult(captured);
        const summary = { ...outcome, observationStatus: captured.observation.actionable ? 'ready' : 'unavailable',
          afterObservation: captured.observation,
          ...(!captured.observation.actionable ? { observationHint: outcome.dispatchAttempted ? '动作已派发，后观察暂不可操作；请核验，不要重复动作。' : '动作未派发，当前观察不可操作；请根据原因恢复。' } : {}) };
        // 后观察只读不代表动作失败；误判会让模型重复点击已完成的动作。
        return { ...result, isError: outcome.status === 'rejected',
          content: [{ type: 'text', text: JSON.stringify({ ...summary, afterObservation: modelObservation(captured.observation) }) }, ...observed.content.filter(part => part.type === 'image')],
          details: { ...(result.details as Record<string, unknown> | undefined), ...observed.details, summary } };
      } catch (error) {
        signal?.throwIfAborted();
        return { isError: true, details: {}, content: [{ type: 'text', text: JSON.stringify({ ...outcome,
          observationStatus: 'unavailable', observationError: { code: 'capture_failed',
            message: error instanceof Error ? error.message : String(error) }, stopTask: true }) }] };
      }
    } }));
}
