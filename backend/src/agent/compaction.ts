import { compact, type AgentSession, type ExtensionFactory, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { taskAnchorType } from '../subagent/recovery.js';
import type { RunKey } from '../subagent/types.js';
import type { TaskState } from '../tools/task-state.js';
import { taskCheckpointType } from '../trace/trace-data.js';

export function compactionExtension(currentSession: () => AgentSession,
  pendingAnchors?: () => readonly RunKey[], onError?: (error: unknown) => void): ExtensionFactory {
  return pi => {
    pi.on('session_before_compact', async event => {
      const instructions = compactionInstructions(event.branchEntries, pendingAnchors?.());
      if (!instructions) return;
      try {
        const session = currentSession();
        const model = session.model;
        if (!model) throw new Error('压缩上下文时没有可用模型。');
        const auth = await session.modelRuntime.getAuth(model, { signal: event.signal });
        const requestModel = auth?.auth.baseUrl ? { ...model, baseUrl: auth.auth.baseUrl } : model;
        const headers = auth?.auth.headers && Object.fromEntries(Object.entries(auth.auth.headers)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
        const customInstructions = [event.customInstructions, instructions].filter(Boolean).join('\n\n');
        // Pi 1.4 lets the hook supply the result, but does not let it return updated instructions.
        const compaction = await compact(event.preparation, requestModel, auth?.auth.apiKey, headers,
          customInstructions, event.signal, session.thinkingLevel, session.agent.streamFunction, auth?.env,
          session.settingsManager.getRetrySettings());
        return { compaction };
      } catch (error) {
        if (!event.signal.aborted) onError?.(error);
        return { cancel: true };
      }
    });
  };
}

function compactionInstructions(branch: SessionEntry[], pending?: readonly RunKey[]) {
  const active = pending && new Set(pending.map(({ taskId, runSeq }) => `${taskId}:${runSeq}`));
  const anchors = branch.flatMap(entry => {
    if (entry.type !== 'custom' || entry.customType !== taskAnchorType) return [];
    const { taskId, runSeq } = entry.data as RunKey;
    return !active || active.has(`${taskId}:${runSeq}`) ? [{ taskId, runSeq, anchor: entry.id }] : [];
  });
  const checkpoint = branch.findLastIndex(entry => entry.type === 'custom' && entry.customType === taskCheckpointType);
  const latestPlan = branch.slice(checkpoint + 1).findLast(entry => entry.type === 'message' && entry.message.role === 'toolResult' &&
    !entry.message.isError && (entry.message.toolName === 'task_plan' || entry.message.toolName === 'task_progress'));
  const plan = latestPlan?.type === 'message' && latestPlan.message.role === 'toolResult'
    ? (latestPlan.message.details as { summary?: TaskState } | undefined)?.summary : undefined;
  return [
    anchors.length ? `原样保留这些尚未汇报的子任务标识和分支锚点：${JSON.stringify(anchors)}` : '',
    plan?.kind === 'task_snapshot' ? `保留当前任务计划、步骤进度及核验依据：${JSON.stringify(plan)}` : '',
  ].filter(Boolean).join('\n');
}
