import type { SessionManager, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { containsSensitiveSecret } from '../memory/redact.js';
import { appendMemorySignal } from '../memory/signals.js';
import type { MemoryStore } from '../memory/store.js';
import type { TraceReader } from '../trace/trace-reader.js';
import { formatTraceUri, parseTraceUri, type TracePointer } from '../trace/trace-uri.js';
import type { ToolMetadata } from './tool-metadata.js';

const read = {
  name: 'memory_read', label: '读取记忆与轨迹',
  description: '按行读取记忆、技能文档或执行轨迹。用 nextOffset 继续读取。',
  parameters: Type.Object({
    target: Type.String({ minLength: 1, description: '相对记忆路径或 trace:// 引用。' }),
    offset: Type.Optional(Type.Integer({ minimum: 0, description: '从零起算的行偏移。' })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: '本次最多返回的行数，默认 200。' })),
  }, { additionalProperties: false }),
} satisfies ToolMetadata;

const grep = {
  name: 'memory_grep', label: '搜索记忆与技能',
  description: '在长期记忆和技能文档中搜索文字，返回文件路径和匹配行。',
  parameters: Type.Object({
    query: Type.String({ minLength: 1, description: '要查找的文字，忽略大小写。' }),
    scope: Type.Optional(Type.Union([Type.Literal('wiki'), Type.Literal('skills'), Type.Literal('all')],
      { description: '搜索范围，默认 all。' })),
  }, { additionalProperties: false }),
} satisfies ToolMetadata;

const note = {
  name: 'memory_note', label: '记录长期记忆',
  description: '登记候选记忆，或由主代理保存用户明确要求永久记住的约束。请勿传入凭据或验证码。',
  parameters: Type.Object({
    mode: Type.Union([Type.Literal('candidate'), Type.Literal('remember')],
      { description: 'candidate 登记候选。remember 写入永久约束。' }),
    content: Type.String({ minLength: 1, description: '一条独立的记忆。' }),
    category: Type.Optional(Type.Union([Type.Literal('preference'), Type.Literal('fact'), Type.Literal('skill_hint')])),
  }, { additionalProperties: false }),
} satisfies ToolMetadata;

export const memoryToolMetadata = [read, grep, note];

function result(summary: object) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(summary) }], details: { summary } };
}

export function createMemoryTools(options: {
  store: MemoryStore;
  sessionManager: SessionManager;
  sessionId: string;
  subagent?: boolean;
  secrets?: readonly string[];
  traces?: Pick<TraceReader, 'readPointer'>;
  ownsSubagentTrace?(taskId: string): boolean;
}): ToolDefinition[] {
  const { store, sessionManager, sessionId, subagent, secrets, traces } = options;
  const canReadTrace = ({ kind, id }: TracePointer) => subagent ? kind === 'subagent' && id === sessionId
    : kind === 'main' ? id === sessionId : options.ownsSubagentTrace?.(id) === true;

  const readTool: ToolDefinition<typeof read.parameters> = { ...read,
    async execute(sourceCallId, { target, offset, limit }, signal) {
      signal?.throwIfAborted();
      if (target.startsWith('trace://')) {
        if (!canReadTrace(parseTraceUri(target))) throw new Error('只能读取当前会话授权的执行轨迹。');
        if (!traces) throw new Error('当前会话未配置轨迹读取。');
        const page = traces.readPointer(target, { offset, limit });
        if (!page) throw new Error('当前轨迹分支中找不到该引用。');
        return result(page);
      }
      const page = await store.readFile(target, { offset, limit });
      signal?.throwIfAborted();
      if (page.path.startsWith('skills/')) {
        appendMemorySignal(sessionManager, { kind: 'skill_used', path: page.path, sourceCallId }, secrets);
      }
      return result(page);
    },
  };
  const grepTool: ToolDefinition<typeof grep.parameters> = { ...grep,
    async execute(_id, { query, scope }, signal) {
      signal?.throwIfAborted();
      return result({ matches: await store.grep(query, { scope }) });
    },
  };
  const noteTool: ToolDefinition<typeof note.parameters> = { ...note, executionMode: 'sequential',
    async execute(sourceCallId, { mode, content, category }, signal) {
      signal?.throwIfAborted();
      if (mode === 'remember' && subagent) throw new Error('子代理不能直接写入永久记忆，请使用 mode="candidate"。');
      const text = content.trim();
      if (!text) throw new Error('记忆内容不能为空。');
      if (mode === 'candidate') {
        appendMemorySignal(sessionManager, { kind: 'candidate_pref', content: text, category, sourceCallId }, secrets);
        return result({ recorded: 'candidate' });
      }
      if (containsSensitiveSecret(text, secrets)) throw new Error('永久记忆不可包含凭据或验证码。');
      const ref = formatTraceUri({ kind: 'main', id: sessionId, ref: sourceCallId });
      await store.appendHardConstraint(text, ref, secrets);
      appendMemorySignal(sessionManager, { kind: 'remember', content: text, category, sourceCallId, ref }, secrets);
      return result({ recorded: 'remember', ref });
    },
  };
  return [readTool, grepTool, noteTool];
}
