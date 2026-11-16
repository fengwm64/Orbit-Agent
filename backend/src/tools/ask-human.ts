import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

export interface AskHumanRequest {
  toolCallId: string;
  question: string;
  options?: string[];
}

/** ask_human 的回答通道：挂起直到人类回答；signal 中止（用户停止任务）时 reject。 */
export type AskHumanChannel = (request: AskHumanRequest, signal?: AbortSignal) => Promise<{ answer: string }>;

/** 属于 harness：把「必须由人类介入或决策」的场景收敛为一次提问，回答作为工具结果返回模型。 */
export function createAskHumanTool(askHuman: AskHumanChannel): ToolDefinition {
  return {
    name: 'ask_human',
    label: '求助人类',
    executionMode: 'sequential',
    description: '向人类用户提问并等待回答，用于必须由人类介入或决策的情况：权限授权、隐私政策或服务条款接受、需要登录或输入账号密码、需要验证码、确认支付或不可逆操作、存在多个合理选项需要用户选择、或当前信息不足以继续。question 必须完整自包含：说明正在做什么、卡在哪里、需要用户做什么，例如「我需要登录xxxAPP，请在手机上协助完成登录，完成后回复继续」。只要存在可列举的候选回答就必须提供 options，让用户直接点选而不是打字；例如请用户在手机上处理时提供「已完成，继续」「没能完成，需要换方式」，确认操作时提供「确认」「取消」；只有真正开放、无法列举候选的问题才省略 options。涉及密码、验证码、支付等敏感信息时，请用户直接在手机上完成操作后回复，不要让用户把敏感信息发送到对话中。遇到权限授权（包括通知、位置等）、隐私政策或服务条款接受时，立即提问，请用户直接在手机上处理后回复；不要先自行点击允许、拒绝、同意或绕过。此类人工接管优先于只读重试和观察失败后的结束规则，actionable=false 不妨碍提问。用户回复后按新观察核验，再继续原任务；回复不等于已处理。只有不涉及授权或敏感决策、能通过观察和常规操作自主解决的事，才先自主推进。',
    parameters: Type.Object({
      question: Type.String({ minLength: 1, description: '向用户展示的完整问题：说明当前进展、遇到的问题和需要用户做什么。' }),
      options: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 2, maxItems: 6, description: '候选回答；提供后用户以选择题方式点选（仍可自由输入）。存在两个及以上合理候选时应提供，让用户直接点选而不是输入文字。' })),
    }, { additionalProperties: false }),
    async execute(toolCallId, { question, options }, signal, onUpdate) {
      signal?.throwIfAborted();
      const asking = { kind: 'ask_human', phase: 'asking', question, ...(options ? { options } : {}), askedAt: new Date().toISOString() };
      onUpdate?.({ content: [{ type: 'text', text: JSON.stringify(asking) }], details: { summary: asking } });
      const { answer } = await askHuman({ toolCallId, question, options }, signal);
      const summary = { kind: 'ask_human', phase: 'answered', question, ...(options ? { options } : {}), answer, answeredAt: new Date().toISOString() };
      return { content: [{ type: 'text', text: JSON.stringify(summary) }], details: { summary } };
    },
  };
}
