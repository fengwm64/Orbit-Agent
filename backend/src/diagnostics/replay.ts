import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RecordingEntry } from './recording.js';

export function readRecording(directory: string): RecordingEntry[] {
  const lines = readFileSync(join(directory, 'recording.jsonl'), 'utf8').trimEnd().split('\n');
  // 被中断的最后一行不能伪装成完整记录；保留原文件供排查。
  const entries = lines.map(line => JSON.parse(line) as RecordingEntry);
  const session = entries.find(entry => entry.type === 'session');
  if (session?.version !== 1) throw new Error('不支持的录制格式。');
  return entries;
}

export function summarizeRecording(entries: RecordingEntry[]) {
  const requests = entries.filter(entry => entry.type === 'tool_request');
  const counts: Record<string, number> = {};
  const errors: { sequence: number; tool: unknown; error: unknown }[] = [];
  for (const entry of entries) {
    if (entry.type === 'tool_request') counts[String(entry.tool)] = (counts[String(entry.tool)] ?? 0) + 1;
    if (entry.type === 'tool_error') {
      const error = entry.error as Record<string, unknown>;
      const diagnostics = error.diagnostics as Record<string, unknown> | undefined;
      const summary = { ...error };
      if (diagnostics) {
        const { capturedObservation: _capture, ...metadata } = diagnostics;
        summary.diagnostics = metadata;
      }
      errors.push({ sequence: entry.sequence, tool: entry.tool, error: summary });
    }
    if (entry.type === 'tool_result') {
      const result = entry.result as { content: { type: string; text?: string }[] };
      for (const part of result.content) {
        if (part.type !== 'text' || !part.text) continue;
        let value;
        try { value = JSON.parse(part.text); } catch { continue; }
        if (value.error || value.observationError) errors.push({ sequence: entry.sequence, tool: entry.tool, error: value.error ?? value.observationError });
      }
    }
  }
  const completed = new Set(entries.filter(entry => entry.type === 'tool_result' || entry.type === 'tool_error').map(entry => entry.callId));
  const outcome = entries.findLast(entry => entry.type === 'event' && ['task_completed', 'task_failed', 'task_cancelled'].includes(String(entry.event)));
  return { model: entries.find(entry => entry.type === 'session')?.model, outcome: outcome?.event ?? 'incomplete', durationMs: entries.at(-1)?.elapsedMs, tools: counts, errors, unfinishedCalls: requests.filter(entry => !completed.has(entry.callId)).map(entry => entry.callId) };
}

/** 重放已发生的记录，不调用模型、ADB 或手机，也不把未完成请求补发出去。 */
export async function replayRecording(entries: RecordingEntry[], consume: (entry: RecordingEntry) => void | Promise<void>) {
  for (const entry of entries) await consume(entry);
}
