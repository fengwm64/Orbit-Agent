import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { waitForTimer } from '../runtime/timer.js';

export function createAgentWaitTool(policy: { maxDurationMs: number }): ToolDefinition {
  if (!Number.isSafeInteger(policy.maxDurationMs) || policy.maxDurationMs < 1) throw new Error('等待时长上限必须为正整数毫秒。');
  const limitSeconds = policy.maxDurationMs / 1000;
  return {
    name: 'agent_wait', label: '定时等待', executionMode: 'sequential',
    description: `让 harness 等待指定时长（上限 ${limitSeconds} 秒），到时返回工具结果并恢复 Agent 思考。适用于等待应用下载、页面加载或稍后再检查；等待期间不轮询模型，不占用手机。等待应短而有界：搜索或普通加载先用约 3–5 秒，只有明确持续进度或已知慢操作才用 10–15 秒，不要无证据一次等待 20–30 秒。手机会话下唤醒结果附带一次新观察；用户停止任务会取消计时。计时结束不代表目标已就绪，按唤醒时的新观察核验。`,
    parameters: Type.Object({
      durationMs: Type.Integer({ minimum: 1, maximum: policy.maxDurationMs, description: '本次等待时长，毫秒。' }),
      reason: Type.String({ minLength: 1, description: '为什么等待，以及到时准备检查什么。' }),
    }, { additionalProperties: false }),
    async execute(_id, { durationMs, reason }, signal, onUpdate) {
      const result = await waitForTimer(durationMs, signal, schedule => {
        const summary = { kind: 'agent_wait', phase: 'waiting', durationMs, reason, ...schedule };
        onUpdate?.({ content: [{ type: 'text', text: JSON.stringify(summary) }], details: { summary } });
      });
      const summary = { kind: 'agent_wait', phase: 'resumed', durationMs, reason, ...result };
      return { content: [{ type: 'text', text: JSON.stringify(summary) }], details: { summary } };
    },
  };
}
