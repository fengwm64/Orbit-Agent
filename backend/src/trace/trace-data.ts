import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { persistedEntries } from '../subagent/recovery.js';

export const taskCheckpointType = 'orbit_task_checkpoint';
export const harnessContextType = 'orbit_harness_context';
export const subagentCommandType = 'orbit_subagent_command';

export function traceBranch(file: string, leafId?: string | null): SessionEntry[] {
  const entries = persistedEntries(file);
  if (leafId === null) return [];
  const byId = new Map<string, SessionEntry>();
  let durableLeaf: string | undefined;
  // Pi can append descendants of an entry whose write failed. Only a fully
  // linked branch is durable, even if disconnected entries end the file.
  for (const entry of entries) {
    if (entry.parentId && !byId.has(entry.parentId)) continue;
    byId.set(entry.id, entry);
    durableLeaf = entry.id;
  }
  const branch: SessionEntry[] = [];
  let id = leafId ?? durableLeaf;
  while (id) {
    const entry = byId.get(id);
    if (!entry) throw new Error(`Trace 分支条目不存在：${file}#${id}`);
    branch.push(entry);
    byId.delete(id);
    id = entry.parentId ?? undefined;
  }
  return branch.reverse();
}

export function redactTrace<T>(value: T, secrets: readonly string[], stripImages = false): T {
  if (typeof value === 'string') {
    let text: string = value;
    for (const secret of secrets) if (secret) text = text.replaceAll(secret, '[REDACTED]');
    if (stripImages) text = text.replace(/data:image\/[^\s,]+;base64,[A-Za-z0-9+/=_-]+/gi, '[图片已脱敏归档]');
    return text as T;
  }
  if (Array.isArray(value)) return value.map(item => redactTrace(item, secrets, stripImages)) as T;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (stripImages && record.type === 'image') return { type: 'text', text: '[图片已脱敏归档]' } as T;
    return Object.fromEntries(Object.entries(record)
      .filter(([key, item]) => !stripImages || (key !== 'previewScreenshot' && key !== 'base64' &&
        !(key === 'screenshot' && item && typeof item === 'object' && 'data' in item)))
      .map(([key, item]) => [key, redactTrace(item, secrets, stripImages)])) as T;
  }
  return value;
}

export function traceText(content: string | readonly { type: string; text?: string }[]): string {
  return typeof content === 'string' ? content : content.flatMap(part => part.type === 'text' ? [part.text ?? ''] : []).join('\n');
}
