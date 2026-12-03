import { performance } from 'node:perf_hooks';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { writeSessionEvent, type EventWriter, type SessionEventOptions } from '../agent/events.js';

/** MVP 单任务：监测工具/模型失败，响应外部取消，结束时解除订阅。 */
export async function runTask(session: AgentSession, prompt: string, signal: AbortSignal, write: EventWriter, options: SessionEventOptions & { images?: import('@earendil-works/pi-ai').ImageContent[] } = {}) {
  signal.throwIfAborted();
  const started = performance.now();
  let failure: string | undefined;
  let turns = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let finalText = '';
  const abort = () => { void session.abort(); };
  const unsubscribe = session.subscribe(event => {
    writeSessionEvent(event, write, options);
    if (event.type === 'turn_start') {
      turns += 1;
    }
    if (event.type === 'tool_execution_end') {
      toolCalls += 1;
      if (event.isError) toolErrors += 1;
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      if (event.message.stopReason === 'error' || event.message.stopReason === 'aborted') {
        failure = event.message.errorMessage || `模型响应结束：${event.message.stopReason}`;
      } else {
        // Pi 原生自动重试会产生失败的中间消息；后续成功响应必须清除它。
        failure = undefined;
      }
      if (event.message.stopReason === 'stop') {
        finalText = event.message.content.filter(part => part.type === 'text').map(part => part.text).join('');
      }
    }
  });
  signal.addEventListener('abort', abort, { once: true });

  write('task_started');
  try {
    await session.prompt(prompt, { images: options.images });
    signal.throwIfAborted();
    if (failure) throw new Error(failure);
    const summary = { turns, toolCalls, toolErrors, durationMs: Math.round(performance.now() - started) };
    write('task_completed', summary);
    return { ...summary, finalText };
  } catch (error) {
    write(signal.aborted ? 'task_cancelled' : 'task_failed', {
      message: signal.aborted ? String(signal.reason) : error instanceof Error ? error.message : String(error),
    });
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
    unsubscribe();
  }
}
