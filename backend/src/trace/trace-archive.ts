import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ConversationStore } from '../workspace/conversation-store.js';
import { redactTrace, traceBranch } from './trace-data.js';
import { formatTraceUri, type TraceScope } from './trace-uri.js';

export function archiveConversation(store: ConversationStore, subagentSessions: readonly { taskId: string; file: string }[],
  archiveRoot: string, secrets: readonly string[] = []) {
  const archive = (kind: TraceScope, id: string, file: string, leafId?: string | null) => {
    formatTraceUri({ kind, id });
    const entries = traceBranch(file, leafId).map(entry => redactTrace(entry, secrets, true));
    const target = join(archiveRoot, kind, `${id}.jsonl`);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, entries.map(entry => JSON.stringify(entry) + '\n').join(''), { mode: 0o600, flag: 'wx' });
      renameSync(temporary, target);
    } finally { rmSync(temporary, { force: true }); }
  };

  const main = store.traceFile();
  if (main && existsSync(main)) archive('main', store.id, main, store.metadata.leafId);
  const children = subagentSessions.filter(session => existsSync(session.file));
  for (const { taskId, file } of children) archive('subagent', taskId, file);
  for (const { file } of children) rmSync(file, { force: true });
}
