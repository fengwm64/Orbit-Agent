import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { waitForTimer } from '../runtime/timer.js';
import type { ObservedToolMetadata } from './tool-metadata.js';

export function agentWaitMetadata(policy: { maxDurationMs: number }) {
  if (!Number.isSafeInteger(policy.maxDurationMs) || policy.maxDurationMs < 1) throw new Error('等待时长上限必须为正整数毫秒。');
  const limitSeconds = policy.maxDurationMs / 1000;
  return {
    name: 'agent_wait', label: '定时等待',
    description: '暂停当前任务，计时结束后恢复。若本会话已使用手机，唤醒后附带一次新观察。',
    parameters: Type.Object({
      durationSeconds: Type.Number({ minimum: 0.001, maximum: limitSeconds, multipleOf: 0.001, description: '等待时长，单位秒。' }),
      reason: Type.String({ minLength: 1, description: '面向用户的简短说明，包含等待事项与唤醒后要检查的内容。' }),
    }, { additionalProperties: false }),
    observation: { kind: 'action' },
  } satisfies ObservedToolMetadata;
}

export function createAgentWaitTool(policy: { maxDurationMs: number }): ToolDefinition {
  const metadata = agentWaitMetadata(policy);
  return {
    ...metadata, executionMode: 'sequential',
    async execute(_id, { durationSeconds, reason }, signal, onUpdate) {
      const durationMs = Math.round(durationSeconds * 1000);
      const result = await waitForTimer(durationMs, signal, schedule => {
        const summary = { kind: 'agent_wait', phase: 'waiting', durationSeconds, durationMs, reason, ...schedule };
        onUpdate?.({ content: [{ type: 'text', text: `等待 ${durationSeconds} 秒…` }], details: { summary } });
      });
      const summary = { kind: 'agent_wait', phase: 'resumed', durationSeconds, durationMs, reason, ...result };
      return { content: [{ type: 'text', text: `已等待 ${durationSeconds} 秒。` }], details: { summary } };
    },
  };
}
