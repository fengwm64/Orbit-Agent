import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import type { DreamingPolicy } from '../app/harness-config.js';
import { taskCheckpointType, traceText } from '../trace/trace-data.js';
import type { TraceReader } from '../trace/trace-reader.js';
import { formatTraceUri, parseTraceUri } from '../trace/trace-uri.js';
import { atomicWrite, readMarkdownFile, statIfExists } from './files.js';
import { redactMemoryText } from './redact.js';
import { memorySignalType, type MemorySignal } from './signals.js';

const cursorSchema = Type.Object({
  lastEntryId: Type.String({ minLength: 1 }),
  updatedAt: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$' }),
  archived: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
const watermarkSchema = Type.Object({
  version: Type.Literal(1),
  traces: Type.Record(Type.String(), cursorSchema),
}, { additionalProperties: false });
export type DreamingWatermark = Static<typeof watermarkSchema>;

interface CollectionOptions {
  memoryRoot: string;
  traces: TraceReader;
  secrets?: readonly string[];
  signal?: AbortSignal;
}
interface EvidenceEntry {
  ref: string;
  type: string;
  text?: string;
  truncated?: boolean;
}
export interface DreamingTrace { uri: string; entries: EvidenceEntry[] }

async function watermarkDirectory(memoryRoot: string, create = false) {
  const directory = join(memoryRoot, '.state');
  if (create) {
    await mkdir(directory, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  const stat = await statIfExists(directory);
  if (stat && !stat.isDirectory()) throw new Error('Dreaming 的 .state 必须是普通目录。');
  return directory;
}

export async function loadWatermark(memoryRoot: string): Promise<DreamingWatermark> {
  const path = join(await watermarkDirectory(memoryRoot), 'watermark.json');
  if (!await statIfExists(path)) return { version: 1, traces: {} };
  const value: unknown = JSON.parse(await readMarkdownFile(path));
  if (!Value.Check(watermarkSchema, value) || Object.entries(value.traces).some(([uri, cursor]) => {
    const pointer = parseTraceUri(uri);
    const time = new Date(cursor.updatedAt);
    return pointer.ref !== undefined || formatTraceUri(pointer) !== uri ||
      !Number.isFinite(time.valueOf()) || time.toISOString() !== cursor.updatedAt;
  })) throw new Error('Dreaming watermark.json 格式无效。');
  return value;
}

export async function saveWatermark(memoryRoot: string, watermark: DreamingWatermark) {
  const directory = await watermarkDirectory(memoryRoot, true);
  await atomicWrite(join(directory, 'watermark.json'), JSON.stringify(watermark, null, 2) + '\n');
}

const signalKinds = new Set<MemorySignal['kind']>(['candidate_pref', 'remember', 'skill_used', 'error_recovery']);
function signalKind(entry: SessionEntry) {
  if (entry.type === 'custom' && entry.customType === memorySignalType) {
    const data = entry.data as MemorySignal | undefined;
    if (data && signalKinds.has(data.kind)) return data.kind;
  }
  if (entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.isError) return 'tool_error';
}

function evidence(entry: SessionEntry, ref: string, secrets: readonly string[] | undefined): EvidenceEntry {
  const kind = signalKind(entry);
  let type: string = kind ?? entry.type;
  let text: string | undefined;
  if (entry.type === 'message') {
    const message = entry.message;
    type = kind ?? message.role;
    if ('content' in message) text = traceText(message.content);
    if (message.role === 'toolResult') text = `${message.toolName}: ${text ?? ''}`;
  } else if (entry.type === 'custom' && kind) {
    const data = entry.data as MemorySignal;
    if (data.kind === 'error_recovery') text = `${data.failedTool}: ${data.error}\nRecovery: ${data.recoveryTool}`;
    else text = data.kind === 'skill_used' ? data.path : data.content;
  } else if (entry.type === 'custom' && entry.customType === taskCheckpointType) {
    const prompt = (entry.data as { rawPrompt?: unknown } | undefined)?.rawPrompt;
    if (typeof prompt === 'string') text = prompt;
    type = 'task_checkpoint';
  } else if (entry.type === 'custom_message') {
    text = traceText(entry.content);
  } else if (entry.type === 'compaction' || entry.type === 'branch_summary') {
    text = entry.summary;
  }
  return { ref, type, ...(text ? { text: redactMemoryText(text, secrets) } : {}) };
}

async function pending({ memoryRoot, traces, secrets, signal }: CollectionOptions) {
  const watermark = await loadWatermark(memoryRoot);
  const sources = [];
  for (const { kind, id, archived } of traces.listSources()) {
    signal?.throwIfAborted();
    const uri = formatTraceUri({ kind, id });
    const cursor = watermark.traces[uri];
    const branch = traces.readActiveBranch(kind, id, secrets);
    const start = cursor ? branch.findIndex(entry => entry.id === cursor.lastEntryId) + 1 : 0;
    const entries = branch.slice(start);
    if (entries.length) sources.push({ kind, id, uri, archived, entries, updatedAt: cursor?.updatedAt ?? '',
      signalCount: entries.filter(signalKind).length });
  }
  return { sources, watermark };
}

export async function countPendingSignals(options: CollectionOptions) {
  const { sources } = await pending(options);
  return { pendingTraces: sources.length, signalCount: sources.reduce((sum, source) => sum + source.signalCount, 0) };
}

function truncateEntry(entry: EvidenceEntry, budget: number) {
  if (!entry.text) return;
  const minimum = { ...entry, text: '', truncated: true };
  if (JSON.stringify(minimum).length > budget) return;
  let low = 0, high = entry.text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (JSON.stringify({ ...minimum, text: entry.text.slice(0, mid) }).length <= budget) low = mid;
    else high = mid - 1;
  }
  return { ...minimum, text: entry.text.slice(0, low).replace(/[\uD800-\uDBFF]$/, '') };
}

/** The character budget covers the serialized trace array, including evidence pointers and JSON escaping. */
export async function collectPendingTraces(options: CollectionOptions & Pick<DreamingPolicy, 'maxTracesPerRun' | 'maxInputChars'>) {
  const { sources, watermark } = await pending(options);
  sources.sort((a, b) => b.signalCount - a.signalCount || a.updatedAt.localeCompare(b.updatedAt) || a.uri.localeCompare(b.uri));
  const traces: DreamingTrace[] = [];
  const nextWatermark: DreamingWatermark = { version: 1, traces: { ...watermark.traces } };
  const updatedAt = new Date().toISOString();
  let signalCount = 0;
  let remaining = options.maxInputChars - 2;
  for (const source of sources) {
    options.signal?.throwIfAborted();
    if (traces.length >= options.maxTracesPerRun) break;
    const trace: DreamingTrace = { uri: source.uri, entries: [] };
    const overhead = JSON.stringify(trace).length + Number(traces.length > 0);
    let budget = remaining - overhead;
    let lastEntryId: string | undefined;
    for (const entry of source.entries) {
      const ref = formatTraceUri({ kind: source.kind, id: source.id, ref: entry.id });
      const item = evidence(entry, ref, options.secrets);
      const cost = JSON.stringify(item).length + Number(trace.entries.length > 0);
      if (cost > budget) {
        if (traces.length || trace.entries.length) break;
        const shortened = truncateEntry(item, budget);
        if (!shortened) throw new Error('Dreaming 输入预算不足以容纳单条轨迹证据指针。');
        trace.entries.push(shortened);
        lastEntryId = entry.id;
        signalCount += Number(Boolean(signalKind(entry)));
        budget -= JSON.stringify(shortened).length;
        break;
      }
      trace.entries.push(item);
      lastEntryId = entry.id;
      signalCount += Number(Boolean(signalKind(entry)));
      budget -= cost;
    }
    if (!lastEntryId) continue;
    traces.push(trace);
    remaining = budget;
    nextWatermark.traces[source.uri] = { lastEntryId, updatedAt, ...(source.archived ? { archived: true } : {}) };
  }
  return { traces, signalCount, watermark, nextWatermark };
}
