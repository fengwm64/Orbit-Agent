import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { writeSessionEvent } from '../agent/events.js';
import { visibleObservation } from '../diagnostics/tool-observation.js';
import { sideChatArgs, sideChatText } from '../subagent/events.js';
import type { TaskRun } from '../subagent/ledger.js';
import { childRunType, childSessionPath, childSessionsDirectory } from '../subagent/recovery.js';
import type { AsyncTaskEvent } from '../subagent/types.js';
import { adjustedUsage } from '../diagnostics/model-input.js';
import { reportArgs, reportEntryType } from '../subagent/report.js';
import { reportDeliverMarkdownMetadata } from '../tools/report-deliver-markdown.js';
import type { ConversationMetadata, TaskCheckpoint } from '../workspace/conversation-store.js';
import { observationReference } from '../workspace/observations.js';
import type { WorkspaceEvent } from '../workspace/workspace.js';
import { harnessContextType, redactTrace, subagentCommandType, taskCheckpointType, traceBranch, traceText } from './trace-data.js';
import { formatTraceUri, parseTraceUri, type TraceScope } from './trace-uri.js';

const reportTool = reportDeliverMarkdownMetadata.name;

export class TraceReader {
  constructor(private readonly options: { workbenchRoot: string; archiveRoot: string; sqlitePath?: string; secrets?: readonly string[] }) {}

  listSources() {
    const { workbenchRoot, sqlitePath, archiveRoot } = this.options;
    const sources = new Map<string, { kind: TraceScope; id: string; archived: boolean }>();
    const list = (path: string) => {
      try { return readdirSync(path, { withFileTypes: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    };
    const add = (kind: TraceScope, id: string, archived: boolean) => {
      sources.set(formatTraceUri({ kind, id }), { kind, id, archived });
    };
    const addFiles = (path: string, kind: TraceScope, archived: boolean) => {
      for (const file of list(path)) {
        if (file.isFile() && file.name.endsWith('.jsonl')) add(kind, basename(file.name, '.jsonl'), archived);
      }
    };
    for (const kind of ['main', 'subagent'] as const) addFiles(join(archiveRoot, kind), kind, true);
    for (const dir of list(workbenchRoot)) {
      if (dir.isDirectory() && existsSync(join(workbenchRoot, dir.name, 'conversation.json'))) {
        const source = this.source('main', dir.name);
        if (source && dirname(source.file) === join(workbenchRoot, dir.name, 'pi')) add('main', dir.name, false);
      }
    }
    if (sqlitePath) addFiles(childSessionsDirectory(sqlitePath), 'subagent', false);
    return [...sources.values()];
  }

  private source(kind: TraceScope, id: string) {
    formatTraceUri({ kind, id });
    if (kind === 'main') {
      const directory = join(this.options.workbenchRoot, id);
      const path = join(directory, 'conversation.json');
      if (existsSync(path)) {
        const metadata = JSON.parse(readFileSync(path, 'utf8')) as ConversationMetadata;
        const piFile = metadata.reportTurn?.piFile ?? metadata.piFile;
        if (piFile) {
          if (basename(piFile) !== piFile) throw new Error('无效的 Pi 会话文件名。');
          const file = join(directory, 'pi', piFile);
          if (existsSync(file)) return { file, leaf: metadata.activeTask || metadata.reportTurn ? undefined : metadata.leafId };
        }
      }
    } else if (this.options.sqlitePath) {
      const file = childSessionPath(this.options.sqlitePath, id);
      if (existsSync(file)) return { file };
    }
    const file = join(this.options.archiveRoot, kind, `${id}.jsonl`);
    if (existsSync(file)) return { file };
  }

  projectWorkspaceEvents(piFile: string | undefined, leafId: string | null | undefined, metadata: ConversationMetadata,
    secrets = this.options.secrets ?? []): WorkspaceEvent[] {
    const events: WorkspaceEvent[] = [];
    let task: TaskCheckpoint | undefined;
    let userAt: string | undefined;
    let reportId: string | undefined;
    let lastAssistant: AssistantMessage | undefined;
    let turns = 0;
    let toolCalls = 0;
    let toolErrors = 0;
    let requestIndex = 0;
    const contexts = new Map<string, { fields: Record<string, unknown>; timestamp: string }[]>();
    const delivered = new Set<string>();
    let pending: { task: TaskCheckpoint; timestamp: string } | undefined;
    const write = (event: string, fields: Record<string, unknown>, timestamp: string, taskId = reportId ?? task?.taskId) => {
      events.push(redactTrace({ ...fields, event, taskId, timestamp, sequence: events.length + 1 }, secrets));
    };
    const finish = (timestamp: string, status?: ConversationMetadata['status'], error?: string) => {
      if (!userAt) return;
      const derived = lastAssistant?.stopReason === 'aborted' ? 'cancelled'
        : lastAssistant?.stopReason === 'error' ? 'failed'
        : lastAssistant?.stopReason === 'stop' ? 'completed' : 'interrupted';
      const terminal = status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'interrupted' ? status : derived;
      write(`task_${terminal}`, terminal === 'completed'
        ? { turns, toolCalls, toolErrors, durationMs: Math.max(0, Date.parse(timestamp) - Date.parse(userAt)) }
        : { message: error ?? lastAssistant?.errorMessage ?? (terminal === 'interrupted' ? '服务重启导致本轮任务中断。' : undefined) }, timestamp);
      userAt = undefined;
      lastAssistant = undefined;
      turns = toolCalls = toolErrors = 0;
      task = undefined;
      reportId = undefined;
    };
    const start = (checkpoint: TaskCheckpoint, timestamp: string) => {
      task = checkpoint;
      userAt = timestamp;
      const { rawPrompt, model, thinkingLevel, attachments, fast } = checkpoint;
      write('user_message', { text: rawPrompt, model, thinkingLevel, attachments, fast }, timestamp);
      for (const context of contexts.get(checkpoint.taskId) ?? []) write('harness_context', context.fields, context.timestamp);
      contexts.delete(checkpoint.taskId);
    };
    let lastTime = metadata.createdAt;
    let fast = false;
    for (const entry of piFile ? traceBranch(piFile, leafId) : []) {
      const timestamp = entry.timestamp;
      if (entry.type === 'custom') {
        if (entry.customType === taskCheckpointType) {
          finish(lastTime);
          const checkpoint = entry.data as TaskCheckpoint;
          pending = { task: checkpoint, timestamp };
        } else if (entry.customType === harnessContextType) {
          const { taskId, fast: reportFast, ...fields } = entry.data as Record<string, unknown> & { taskId?: string };
          if (pending && pending.task.taskId === taskId) {
            start(pending.task, pending.timestamp);
            pending = undefined;
          }
          if (fields.kind === 'subagent_report_wake') {
            if (taskId && taskId !== reportId) {
              finish(lastTime);
              reportId = taskId;
              userAt = timestamp;
              pending = undefined;
            }
            if (typeof reportFast === 'boolean') fast = reportFast;
          } else if (taskId && taskId !== task?.taskId && taskId !== reportId) {
            const queued = contexts.get(taskId) ?? [];
            queued.push({ fields, timestamp });
            contexts.set(taskId, queued);
            continue;
          }
          write('harness_context', fields, timestamp, taskId);
        }
        continue;
      }
      if (entry.type === 'custom_message' && entry.customType === reportEntryType) {
        finish(lastTime);
        pending = undefined;
        reportId = (entry.details as { batchId?: string } | undefined)?.batchId;
        userAt = timestamp;
        continue;
      }
      if (entry.type !== 'message') continue;
      const { message } = entry;
      if (message.role === 'user') {
        const rawPrompt = traceText(message.content);
        const report = /^汇报上面的后台子任务结果（批次 ([^）]+)）。(?:\n\n|$)/.exec(rawPrompt);
        if (report && !pending) {
          if (reportId !== report[1]) finish(lastTime);
          reportId = report[1];
          userAt ??= timestamp;
        } else if (!(task && !lastAssistant && userAt)) {
          finish(lastTime);
          start({ taskId: pending?.task.taskId ?? entry.id, rawPrompt, model: metadata.model,
            thinkingLevel: metadata.thinkingLevel, fast: false, ...pending?.task }, pending?.timestamp ?? timestamp);
          fast = task!.fast;
          pending = undefined;
        } else {
          fast = task.fast;
        }
      } else if (message.role === 'assistant') {
        lastAssistant = message;
        turns++;
        const usage = adjustedUsage(message.usage, fast);
        const { input, output, cacheRead, cacheWrite, totalTokens } = usage;
        write('model_input_usage', { requestIndex: ++requestIndex, stopReason: message.stopReason,
          durationMs: message.durationMs, usage: { ...usage, totalInput: input + cacheRead + cacheWrite,
            totalTokens: totalTokens ?? input + output + cacheRead + cacheWrite } }, timestamp);
        const content = reportId ? message.content.map(part => part.type === 'toolCall' && part.name === reportTool
          ? { type: part.type, id: part.id, name: part.name, arguments: reportArgs(part.arguments) } as const : part) : message.content;
        writeSessionEvent({ type: 'message_end', message: { ...message, usage, content } },
          (event, fields = {}) => write(event, fields, timestamp));
        for (const call of content) if (call.type === 'toolCall') {
          write('tool_execution_start', { toolCallId: call.id, tool: call.name, args: call.arguments }, timestamp);
        }
      } else if (message.role === 'toolResult') {
        toolCalls++;
        if (message.isError) toolErrors++;
        writeSessionEvent({ type: 'tool_execution_end', toolName: message.toolName, toolCallId: message.toolCallId,
          isError: message.isError, result: message }, (event, fields = {}) => {
          const observation = visibleObservation(message, { id: message.toolCallId, timestamp });
          const delivery = reportId && message.toolName === reportTool && !message.isError
            ? fields.result as { artifactId?: string; name?: string } | undefined : undefined;
          if (delivery?.artifactId) {
            const key = `${reportId}:${delivery.artifactId}`;
            if (delivered.has(key)) fields.result = { name: delivery.name, existingArtifactId: delivery.artifactId, duplicate: true };
            else fields.details = { delivery };
            delivered.add(key);
          }
          write(event, { ...fields, ...(observation ? { observation: observationReference(message.toolCallId, observation) } : {}) }, timestamp);
        });
      }
      lastTime = timestamp;
    }
    const unfinished = metadata.activeTask ?? metadata.unpersistedTask;
    if (unfinished && unfinished.taskId !== task?.taskId) {
      finish(lastTime);
      if (pending?.task.taskId === unfinished.taskId && typeof pending.task.rawPrompt === 'string') start(pending.task, pending.timestamp);
      else if (unfinished.checkpoint) start(unfinished.checkpoint, unfinished.startedAt);
      else {
        task = { taskId: unfinished.taskId, rawPrompt: '', model: metadata.model, thinkingLevel: metadata.thinkingLevel, fast: false };
        userAt = unfinished.startedAt;
      }
    }
    if (!task && !reportId && pending && typeof pending.task.rawPrompt === 'string' &&
        ['failed', 'cancelled', 'interrupted'].includes(metadata.status)) start(pending.task, pending.timestamp);
    const status = reportId ? undefined : metadata.activeTask ? 'interrupted' : metadata.status;
    finish(status === 'completed' || reportId ? lastTime : metadata.updatedAt, status, metadata.unpersistedTask?.error);
    return events;
  }

  readToolObservation(convId: string, toolCallId: string, secrets = this.options.secrets ?? []) {
    const source = this.source('main', convId);
    if (!source) return;
    for (const entry of traceBranch(source.file, source.leaf).reverse()) {
      if (entry.type !== 'message' || entry.message.role !== 'toolResult' || entry.message.toolCallId !== toolCallId) continue;
      const observation = visibleObservation(entry.message, { id: toolCallId, timestamp: entry.timestamp });
      if (observation) return redactTrace({ ...observation, id: toolCallId }, secrets);
      return;
    }
  }

  projectSubagentEvents(sqlitePath: string, taskId: string, terminalRuns: TaskRun[], secrets = this.options.secrets ?? []): AsyncTaskEvent[] {
    formatTraceUri({ kind: 'subagent', id: taskId });
    const active = childSessionPath(sqlitePath, taskId);
    const file = existsSync(active) ? active : join(this.options.archiveRoot, 'subagent', `${taskId}.jsonl`);
    const events: Omit<AsyncTaskEvent, 'sequence'>[] = [];
    const text = (value: string, max?: number) => sideChatText(value, max, secrets);
    let runSeq = 1;
    let awaitingInstruction = false;
    const write = (event: string, timestamp: string, fields: Record<string, unknown> = {}) =>
      events.push({ ...fields, event, timestamp, taskId, runSeq });
    for (const entry of traceBranch(file)) {
      const { timestamp } = entry;
      if (entry.type === 'custom' && entry.customType === childRunType) {
        const marker = entry.data as { runSeq: number; instruction?: string };
        runSeq = marker.runSeq;
        awaitingInstruction = marker.instruction === undefined;
        if (marker.instruction !== undefined) write('task_started', timestamp, { instruction: text(marker.instruction) });
      } else if (entry.type === 'custom_message' && entry.customType === subagentCommandType) {
        const { msgId, source, mode } = (entry.details ?? {}) as Record<string, unknown>;
        write('command_applied', timestamp, { msgId, source, mode, text: text(traceText(entry.content)) });
      } else if (entry.type === 'message') {
        const message = entry.message;
        if (message.role === 'user' && awaitingInstruction) {
          write('task_started', timestamp, { instruction: text(terminalRuns.find(run => run.runSeq === runSeq)?.instruction ?? traceText(message.content)) });
          awaitingInstruction = false;
        } else if (message.role === 'assistant') {
          const thinking = message.content.flatMap(part => part.type === 'thinking' ? [part.thinking] : []).join('');
          write('assistant_message', timestamp, { messageId: String(message.timestamp),
            text: text(message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('')),
            ...(thinking ? { thinking: text(thinking) } : {}), stopReason: message.stopReason });
          for (const call of message.content) if (call.type === 'toolCall') {
            write('tool_execution_start', timestamp, { toolCallId: call.id, tool: call.name, args: sideChatArgs(call.arguments, text) });
            if (call.name === 'ask_human' && typeof call.arguments.question === 'string') {
              write('ask_human_asked', timestamp, { questionId: call.id, toolCallId: call.id, text: text(call.arguments.question),
                options: Array.isArray(call.arguments.options) ? call.arguments.options.filter(option => typeof option === 'string').map(option => text(option)) : undefined });
            }
          }
        } else if (message.role === 'toolResult') {
          const result = text(traceText(message.content), 4096);
          write('tool_execution_end', timestamp, { toolCallId: message.toolCallId, tool: message.toolName, result, isError: message.isError });
          const details = message.details as { msgId?: string; questionId?: string; summary?: { answer?: string } } | undefined;
          if (message.toolName === 'ask_human' && !message.isError && details?.msgId) {
            write('ask_human_answered', timestamp, { questionId: details.questionId ?? message.toolCallId, msgId: details.msgId,
              answer: text(details.summary?.answer ?? result) });
            write('command_applied', timestamp, { msgId: details.msgId, source: 'user', mode: 'ask_human_reply', text: text(details.summary?.answer ?? result) });
          }
        }
      }
    }
    for (const run of terminalRuns) {
      if (run.taskId !== taskId) continue;
      runSeq = run.runSeq;
      write(`task_${run.status}`, run.finishedAt ?? run.updatedAt, { status: run.status,
        summary: run.summary === undefined ? undefined : text(run.summary),
        message: run.error === undefined ? undefined : text(run.error) });
    }
    return events.sort((a, b) => Number(a.runSeq) - Number(b.runSeq) || String(a.timestamp).localeCompare(String(b.timestamp)))
      .map((event, index) => ({ ...event, sequence: index + 1 } as AsyncTaskEvent));
  }

  readActiveBranch(kind: TraceScope, id: string, secrets = this.options.secrets ?? []) {
    const source = this.source(kind, id);
    return source ? redactTrace(traceBranch(source.file, source.leaf), secrets, true) : [];
  }

  readPointer(uri: string, { offset = 0, limit = 200 }: { offset?: number; limit?: number } = {}) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) {
      throw new Error('Trace 行偏移必须为非负整数，行数限制必须为正整数。');
    }
    const { kind, id, ref } = parseTraceUri(uri);
    const branch = this.readActiveBranch(kind, id);
    const entry = ref === undefined ? undefined : branch.findLast(item => item.id === ref ||
      (item.type === 'message' && item.message.role === 'toolResult' && item.message.toolCallId === ref));
    const entryText = (item: typeof branch[number]) => {
      if (item.type === 'message' && 'content' in item.message) return traceText(item.message.content);
      if (item.type === 'custom_message') return traceText(item.content);
      if (item.type === 'compaction' || item.type === 'branch_summary') return item.summary;
      if (item.type === 'custom') {
        const data = item.data as { text?: unknown; rawPrompt?: unknown } | undefined;
        const value = data?.text ?? data?.rawPrompt;
        if (typeof value === 'string') return value;
      }
      return '';
    };
    if (ref === undefined ? !branch.length : !entry) return undefined;
    const lines = (entry ? entryText(entry) : branch.map(entryText).filter(Boolean).join('\n')).split(/\r?\n/);
    const selected = lines.slice(offset, offset + limit);
    const end = offset + selected.length;
    return { text: selected.join('\n'), offset, totalLines: lines.length, nextOffset: end < lines.length ? end : undefined };
  }
}
