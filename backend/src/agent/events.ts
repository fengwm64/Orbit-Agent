import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { sanitizeValidationErrorText } from './context/project.js';
import { visibleObservation, visibleResult } from '../diagnostics/tool-observation.js';

export type EventWriter = (event: string, fields?: Record<string, unknown>) => void;

/** Harness 注入可观测事件（event = 'harness_context'）：凡是 Harness 静默注入模型上下文的
 *  附加信息（附件清单、循环提醒、联网预算提醒/硬挡、接管唤醒、eval 落盘指引）及上下文水位线投影统一以此事件
 *  写入会话事件流。执行时间线按 title/summary 成行，text 为注入给模型的确切正文，
 *  note 为面向用户的说明，meta 为各注入点的关联元数据（toolCallId、预算计数等）。 */
export interface HarnessContextFields {
  /** 稳定标识：attachments | loop_warning | web_budget | web_budget_block | takeover_wake | eval_spill | context_projection。 */
  kind: string;
  /** 时间线行与详情标题（短标签）。 */
  title: string;
  /** 行名后缀（可省略）。 */
  summary?: string;
  /** 注入给模型的确切正文（可省略）。 */
  text?: string;
  /** 面向用户的说明（可省略）。 */
  note?: string;
  /** 关联元数据（可省略）。 */
  meta?: Record<string, unknown>;
}
/** 模型实际收到的工具结果：文本与图片数量，不含 Base64；宿主 details 另存。 */
function modelToolOutput(result: { content?: readonly { type: string; text?: string }[] }, isError = false) {
  return {
    text: result.content?.filter(part => part.type === 'text').map(part => {
      const text = part.text ?? '';
      return isError ? sanitizeValidationErrorText(text) : text;
    }).join('\n') ?? '',
    images: result.content?.filter(part => part.type === 'image').length ?? 0,
  };
}
export interface SessionEventOptions { streamText?: boolean; includeObservations?: boolean }

/** JSON Lines 便于观察顺序；不输出配置、请求头或完整 SDK 事件。 */
export function createEventWriter(secrets: string[] = []): EventWriter {
  return (event, fields = {}) => {
    if (event === 'model_request') return; // 原始请求供查看器/显式录制使用，不倾倒到终端。
    let line = JSON.stringify({ timestamp: new Date().toISOString(), event, ...fields });
    for (const secret of secrets) {
      if (secret) line = line.split(secret).join('[REDACTED]');
    }
    console.info(line);
  };
}

/** 订阅仅呈现事件；启动循环的是 session.prompt。 */
export function writeSessionEvent(event: AgentSessionEvent, write: EventWriter, options: SessionEventOptions = {}): void {
  switch (event.type) {
    case 'agent_start':
    case 'turn_start':
      write(event.type);
      break;
    case 'tool_execution_start':
      write(event.type, { toolCallId: event.toolCallId, tool: event.toolName, args: event.args });
      break;
    case 'tool_execution_end':
      write(event.type, {
        toolCallId: event.toolCallId, tool: event.toolName,
        isError: event.isError, durationMs: event.durationMs,
        result: visibleResult(event.result),
        modelOutput: modelToolOutput(event.result, event.isError),
        ...(options.includeObservations ? { observation: visibleObservation(event.result, { id: event.toolCallId, timestamp: new Date().toISOString() }) } : {}),
      });
      break;
    case 'tool_execution_update':
      write(event.type, { toolCallId: event.toolCallId, tool: event.toolName,
        result: visibleResult(event.partialResult), modelOutput: modelToolOutput(event.partialResult) });
      break;
    case 'message_update':
      if (options.streamText && event.assistantMessageEvent.type === 'text_delta') {
        write('assistant_delta', { messageId: String(event.message.timestamp), delta: event.assistantMessageEvent.delta });
      }
      break;
    case 'message_end':
      if (event.message.role === 'assistant') {
        const text = event.message.content.filter(part => part.type === 'text').map(part => part.text).join('');
        const thinking = event.message.content.filter(part => part.type === 'thinking').map(part => part.thinking).join('');
        // 完整保留模型输出的每个内容块（text/thinking/toolCall 及签名、argumentsError 等），任何块都不丢弃。
        const content = event.message.content;
        const { input, output, cacheRead, cacheWrite, totalTokens, cost } = event.message.usage;
        write('assistant_message', { messageId: String(event.message.timestamp), model: event.message.model, text, thinking, content, stopReason: event.message.stopReason, durationMs: event.message.durationMs,
          usage: { input, output, cacheRead, cacheWrite, totalTokens, cost },
          ...(event.message.errorMessage ? { errorMessage: event.message.errorMessage } : {}),
        });
      }
      break;
    case 'turn_end':
      write(event.type, { toolResults: event.toolResults.length });
      break;
    case 'agent_end':
      write(event.type, { willRetry: event.willRetry });
      break;
    case 'auto_retry_start':
      write(event.type, { attempt: event.attempt, maxAttempts: event.maxAttempts,
        delayMs: event.delayMs, errorMessage: event.errorMessage });
      break;
    case 'auto_retry_end':
      write(event.type, { attempt: event.attempt, success: event.success,
        ...(event.finalError ? { finalError: event.finalError } : {}) });
      break;
    case 'agent_settled':
      write(event.type, { aborted: event.aborted });
      break;
  }
}
