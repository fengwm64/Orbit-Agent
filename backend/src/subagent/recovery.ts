import { createHash } from 'node:crypto';
import { readFileSync, truncateSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent';
import type { ToolCall } from '@earendil-works/pi-ai';
import { backendDirectory } from '../app/config.js';
import { browserCommandNames } from '../browser/command-codec.js';
import type { TaskLedger, TaskRun } from './ledger.js';
import type { PendingSideEffect, RunKey } from './types.js';

export const taskAnchorType = 'orbit_subagent_anchor';
export const childRunType = 'orbit_subagent_run';
export const childSessionsDirectory = (sqlitePath: string) => join(dirname(sqlitePath), 'sessions');
export const childSessionPath = (sqlitePath: string, taskId: string) =>
  join(childSessionsDirectory(sqlitePath), `${taskId}.jsonl`);

// Pi appends newline-terminated records. Only complete writes confirm a side effect or delivery.
export function persistedEntries(file: string, options: { repairTail?: boolean; containing?: readonly string[] } = {}): SessionEntry[] {
  let data: Buffer;
  try { data = readFileSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const end = data.lastIndexOf(10) + 1;
  if (options.repairTail && end < data.length) truncateSync(file, end);
  return data.subarray(0, end).toString('utf8').split('\n').filter(Boolean)
    .filter(line => !options.containing || options.containing.some(marker => line.includes(marker)))
    .map(line => JSON.parse(line)).filter(entry => entry.type !== 'session');
}

export function taskAnchorId(entries: SessionEntry[], run: RunKey) {
  return entries.find(entry => {
    if (entry.type !== 'custom' || entry.customType !== taskAnchorType) return false;
    const data = entry.data as Partial<RunKey> | undefined;
    return data?.taskId === run.taskId && data.runSeq === run.runSeq;
  })?.id;
}

function branch(entries: SessionEntry[]) {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const chain: SessionEntry[] = [];
  for (let entry = entries.at(-1); entry; entry = entry.parentId ? byId.get(entry.parentId) : undefined) {
    chain.push(entry);
    byId.delete(entry.id);
  }
  return chain.reverse();
}

function runMarker(entry: SessionEntry | undefined) {
  if (entry?.type === 'custom' && entry.customType === childRunType) return entry.data as RunKey;
}

export function terminalReply(sqlitePath: string, run: TaskRun) {
  const entries = branch(persistedEntries(childSessionPath(sqlitePath, run.taskId)));
  const marker = entries.findLastIndex(entry => Boolean(runMarker(entry)));
  if (marker >= 0 && runMarker(entries[marker])?.runSeq !== run.runSeq) return;
  const entry = entries.slice(marker + 1).findLast(entry =>
    entry.type === 'custom_message' || (entry.type === 'message' && entry.message.role !== 'system'));
  if (entry?.type !== 'message' || entry.message.role !== 'assistant' || entry.message.stopReason !== 'stop' ||
    entry.message.content.some(part => part.type === 'toolCall') ||
    (marker < 0 && (!run.startedAt || entry.message.timestamp < Date.parse(run.startedAt)))) return;
  return entry.message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
}

const readonlyComputerTools = new Set(['computer_read', 'computer_ls', 'computer_find', 'computer_grep']);
const readonlyPhoneTools = new Set(['phone_observe', 'phone_list_apps']);
const readonlyBrowserCommands = new Set(['snapshot', 'screenshot', 'get', 'is', 'find']);
const artifactTools = new Set(['artifact_save', 'artifact_use', 'artifact_deliver']);
const knownBrowserCommands = new Set<string>(browserCommandNames);
const summaryFields = ['path', 'command', 'timeout', 'edits', 'content', 'observationId', 'x', 'y', 'key',
  'direction', 'mode', 'text', 'packageName', 'artifactId', 'target', 'fileName'];

function browserCommands(args: unknown) {
  const commands = (args as { commands?: unknown } | null)?.commands;
  return Array.isArray(commands) ? commands as (Record<string, unknown> | null)[] : [];
}

export function sideEffectDomain(tool: string, args: unknown): PendingSideEffect['domain'] | undefined {
  if (tool === 'browser_act') {
    const commands = browserCommands(args);
    const readOnly = commands.length > 0 && commands.every(command => command &&
      ((typeof command.command === 'string' && readonlyBrowserCommands.has(command.command)) ||
        (command.command === 'tab' && command.action === 'list') ||
        (command.command === 'wait' && !Object.hasOwn(command, 'download'))));
    return readOnly ? undefined : 'browser';
  }
  if (tool.startsWith('computer_') && !readonlyComputerTools.has(tool)) return 'computer';
  if (tool.startsWith('phone_') && !readonlyPhoneTools.has(tool)) return 'phone';
  if (artifactTools.has(tool)) return 'other';
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

export function argsFingerprint(args: unknown) {
  return createHash('sha256').update(JSON.stringify(canonical(args)) ?? '').digest('hex');
}

function argsSummary(tool: string, args: unknown) {
  if (tool === 'browser_act') {
    const commands = browserCommands(args);
    const names = commands.slice(0, 8).map(command => {
      const name = command?.command;
      return typeof name === 'string' && knownBrowserCommands.has(name) ? name : '未知命令';
    });
    return `${commands.length} 条命令${names.length ? `（${names.join('、')}）` : ''}，参数值已隐藏`;
  }
  const fields = args && typeof args === 'object' ? summaryFields.filter(key => Object.hasOwn(args, key)) : [];
  return fields.length ? `参数：${fields.join('、')}（值已隐藏）` : '参数值已隐藏';
}

export function repairDanglingToolCalls(sqlitePath: string, ledger: TaskLedger, run: TaskRun) {
  const file = childSessionPath(sqlitePath, run.taskId);
  const entries = branch(persistedEntries(file, { repairTail: true }));
  const calls: ToolCall[] = [];
  const results = new Set<string>();
  let assistantTime: number | undefined;
  for (const entry of entries.toReversed()) {
    if (entry.type !== 'message') continue;
    const message = entry.message;
    if (message.role === 'user') break;
    if (message.role === 'toolResult') results.add(message.toolCallId);
    if (message.role === 'assistant') {
      assistantTime = message.timestamp;
      for (const part of message.content) {
        if (part.type === 'toolCall' && !results.has(part.id)) calls.push(part);
      }
      break;
    }
  }
  if (!calls.length) return;
  const marker = runMarker(entries.findLast(entry => Boolean(runMarker(entry))));
  const source = marker ? ledger.get(marker) : ledger.previousExecution(run, assistantTime!);
  if (!source || source.taskId !== run.taskId || source.runSeq >= run.runSeq || !source.claimedAt) {
    throw new Error('找不到悬空工具调用所属的子任务代次。');
  }
  const manager = SessionManager.open(file, dirname(file), backendDirectory);
  for (const call of calls) {
    const domain = sideEffectDomain(call.name, call.arguments);
    if (domain) ledger.recordSideEffect(source, call.id, call.name, domain, argsSummary(call.name, call.arguments),
      argsFingerprint(call.arguments));
    manager.appendMessage({
      role: 'toolResult', toolCallId: call.id, toolName: call.name, timestamp: Date.now(), isError: true,
      content: [{ type: 'text', text: domain ? '旧进程结束前没有记录此调用的结果。外部状态待核验，请先观察或询问用户。'
        : '旧进程结束前没有记录此调用的结果。' }],
    });
  }
}
