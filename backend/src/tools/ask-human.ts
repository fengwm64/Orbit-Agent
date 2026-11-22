import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { ToolMetadata } from './tool-metadata.js';

export interface AskHumanRequest {
  toolCallId: string;
  question: string;
  options?: string[];
}

/** ask_human 的回答通道：挂起直到人类回答；signal 中止（用户停止任务）时 reject。 */
export type AskHumanChannel = (request: AskHumanRequest, signal?: AbortSignal) => Promise<{ answer: string }>;

const askHumanParameters = Type.Object({
  question: Type.String({ minLength: 1, description: '向用户展示的完整问题：说明当前进展、遇到的问题和需要用户做什么。' }),
  options: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 2, maxItems: 6, description: '候选回答；提供后用户以选择题方式点选，仍可自由输入。' })),
}, { additionalProperties: false });

export const askHumanMetadata = {
  name: 'ask_human',
  label: '求助人类',
  description: '向用户提问并等待回答，用于必须由用户处理或决定的情况：权限授权、隐私政策或服务条款、登录与验证码、支付或不可逆操作、多个合理选择，以及信息不足。遇到权限、隐私或条款弹窗时直接提问，不要自行点允许、拒绝或同意。question 要完整自包含：说明正在做什么、卡在哪里、需要用户做什么。存在可列举的候选回答时提供 options（2–6 项），让用户直接点选，例如「已完成，继续」「取消」。密码、验证码、支付等敏感信息请用户直接在手机上完成，不要发到对话中。回答后返回结果，手机会话下附带一次新观察。',
  parameters: askHumanParameters,
} satisfies ToolMetadata;

/** 属于 harness：把「必须由人类介入或决策」的场景收敛为一次提问，回答作为工具结果返回模型。 */
export function createAskHumanTool(askHuman: AskHumanChannel): ToolDefinition<typeof askHumanMetadata.parameters> {
  return {
    ...askHumanMetadata,
    executionMode: 'sequential',
    async execute(toolCallId, { question, options }, signal, onUpdate) {
      signal?.throwIfAborted();
      const asking = { kind: 'ask_human', phase: 'asking', question, ...(options ? { options } : {}), askedAt: new Date().toISOString() };
      onUpdate?.({ content: [{ type: 'text', text: '等待用户回答。' }], details: { summary: asking } });
      const { answer } = await askHuman({ toolCallId, question, options }, signal);
      const summary = { kind: 'ask_human', phase: 'answered', question, ...(options ? { options } : {}), answer, answeredAt: new Date().toISOString() };
      return { content: [{ type: 'text', text: `用户回答：${answer}` }], details: { summary } };
    },
  };
}
