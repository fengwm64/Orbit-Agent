import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { waitForTimer } from '../runtime/timer.js';
import type { ToolMetadata } from './tool-metadata.js';

export function agentWaitMetadata(policy: { maxDurationMs: number }) {
  if (!Number.isSafeInteger(policy.maxDurationMs) || policy.maxDurationMs < 1) throw new Error('等待时长上限必须为正整数毫秒。');
  const limitSeconds = policy.maxDurationMs / 1000;
  return {
    name: 'agent_wait', label: '定时等待',
    description: `等待指定时长（上限 ${limitSeconds} 秒），到时返回结果；手机会话下附带一次新观察。适用于下载、安装、页面加载等需要时间的操作。`,
    parameters: Type.Object({
      durationMs: Type.Integer({ minimum: 1, maximum: policy.maxDurationMs, description: '本次等待时长，毫秒。' }),
      reason: Type.String({ minLength: 1, description: '为什么等待，以及到时准备检查什么。' }),
    }, { additionalProperties: false }),
  } satisfies ToolMetadata;
}

export function createAgentWaitTool(policy: { maxDurationMs: number }): ToolDefinition {
  const metadata = agentWaitMetadata(policy);
  return {
    ...metadata, executionMode: 'sequential',
    async execute(_id, { durationMs, reason }, signal, onUpdate) {
      const result = await waitForTimer(durationMs, signal, schedule => {
        const summary = { kind: 'agent_wait', phase: 'waiting', durationMs, reason, ...schedule };
        onUpdate?.({ content: [{ type: 'text', text: `等待 ${durationMs} 毫秒…` }], details: { summary } });
      });
      const summary = { kind: 'agent_wait', phase: 'resumed', durationMs, reason, ...result };
      return { content: [{ type: 'text', text: `已等待 ${durationMs} 毫秒。` }], details: { summary } };
    },
  };
}
