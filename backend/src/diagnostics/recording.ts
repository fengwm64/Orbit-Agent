import { appendFileSync, closeSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { EventWriter } from '../agent/events.js';

export interface RecordingEntry {
  sequence: number;
  elapsedMs: number;
  timestamp: string;
  type: 'session' | 'event' | 'tool_request' | 'tool_result' | 'tool_error';
  [key: string]: unknown;
}

/** 只在显式启用时保存诊断数据；图片外置，工具返回与执行行为保持原样。 */
export function createRecording(directory: string, secrets: string[] = []) {
  mkdirSync(directory, { recursive: true });
  const file = openSync(join(directory, 'recording.jsonl'), 'wx', 0o600);
  const started = performance.now();
  let sequence = 0;
  let failed = false;
  const record = (type: RecordingEntry['type'], fields: Record<string, unknown>) => {
    if (failed) return;
    const entry = { sequence: sequence++, elapsedMs: Math.round(performance.now() - started), timestamp: new Date().toISOString(), type, ...fields };
    let line = JSON.stringify(entry);
    for (const secret of secrets) if (secret) line = line.split(secret).join('[REDACTED]');
    appendFileSync(file, line + '\n');
  };
  return {
    start(model: string, prompt: string, tools: ToolDefinition[], systemPrompt?: string) {
      record('session', { version: 1, model, prompt, systemPrompt, nodeVersion: process.version, tools: tools.map(({ name, description, parameters }) => ({ name, description, parameters })) });
    },
    writer(write: EventWriter): EventWriter {
      return (event, fields = {}) => { record('event', { event, fields }); write(event, fields); };
    },
    wrapTools(tools: ToolDefinition[]): ToolDefinition[] {
      return tools.map(tool => ({
        ...tool,
        async execute(...args) {
          if (failed) return tool.execute(...args);
          const [callId, parameters] = args;
          record('tool_request', { callId, tool: tool.name, parameters });
          let result;
          try { result = await tool.execute(...args); }
          catch (error) {
            const value = error instanceof Error ? error : new Error(String(error));
            record('tool_error', { callId, tool: tool.name, error: { ...value, name: value.name, message: value.message } });
            throw error;
          }
          // 工具可能已产生手机副作用，写盘失败不能把成功动作改报为可重试错误。
          try {
            const content = result.content.map((part, index) => {
              if (part.type !== 'image') return part;
              mkdirSync(join(directory, 'images'), { recursive: true });
              const extension = part.mimeType === 'image/jpeg' ? 'jpg' : part.mimeType === 'image/png' ? 'png' : 'bin';
              const imageFile = `images/${sequence}-${index}.${extension}`;
              writeFileSync(join(directory, imageFile), Buffer.from(part.data, 'base64'), { mode: 0o600 });
              return { type: 'image', mimeType: part.mimeType, imageFile };
            });
            record('tool_result', { callId, tool: tool.name, result: { ...result, content } });
          } catch (error) {
            failed = true;
            console.error('工具已返回，但结果录制失败；请保留原动作结果并检查录制目录。', error instanceof Error ? error.message : String(error));
          }
          return result;
        },
      }));
    },
    close() { closeSync(file); },
  };
}
