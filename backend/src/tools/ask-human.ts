import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { ObservedToolMetadata } from './tool-metadata.js';

export interface AskHumanRequest {
  toolCallId: string;
  question: string;
  options?: string[];
}

/** ask_human 的回答通道：挂起直到人类回答；signal 中止（用户停止任务）时 reject。 */
export interface AskHumanAnswer {
  answer: string;
  msgId?: string;
}

export type AskHumanChannel = (request: AskHumanRequest, signal?: AbortSignal) => Promise<AskHumanAnswer>;

const askHumanParameters = Type.Object({
  question: Type.String({ minLength: 1, description: '直接展示给用户的问题，写清当前进展、卡点和需要用户决定或完成的事。' }),
  options: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 2, maxItems: 6, description: '可直接点选提交的候选回答。用户也可自由输入。' })),
}, { additionalProperties: false });

export const askHumanMetadata = {
  name: 'ask_human',
  label: '求助人类',
  description: '需要用户决定、补充信息或在手机/浏览器预览面板中亲自操作时提问并等待。返回用户回答；若本会话已使用手机，回答后附带一次新观察。',
  parameters: askHumanParameters,
  observation: { kind: 'action' },
} satisfies ObservedToolMetadata;

/** 属于 harness：把「必须由人类介入或决策」的场景收敛为一次提问，回答作为工具结果返回模型。 */
export function createAskHumanTool(askHuman: AskHumanChannel): ToolDefinition<typeof askHumanMetadata.parameters> {
  return {
    ...askHumanMetadata,
    executionMode: 'sequential',
    async execute(toolCallId, { question, options }, signal, onUpdate) {
      signal?.throwIfAborted();
      const asking = { kind: 'ask_human', phase: 'asking', question, ...(options ? { options } : {}), askedAt: new Date().toISOString() };
      onUpdate?.({ content: [{ type: 'text', text: '等待用户回答。' }], details: { summary: asking } });
      const { answer, msgId } = await askHuman({ toolCallId, question, options }, signal);
      signal?.throwIfAborted();
      const summary = { kind: 'ask_human', phase: 'answered', question, ...(options ? { options } : {}), answer, answeredAt: new Date().toISOString() };
      return { content: [{ type: 'text', text: `用户回答：${answer}` }], details: { summary, ...(msgId ? { msgId } : {}) } };
    },
  };
}
