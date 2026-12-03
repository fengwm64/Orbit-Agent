import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { harnessConfig, type WebPolicy } from '../app/harness-config.js';
import type { WebGateway, WebSearchItem } from '../web/deepseek-web.js';
import { WebRequestError, validateWebUrl } from '../web/deepseek-web.js';
import type { WebBudget } from '../web/budget.js';
import type { ToolMetadata } from './tool-metadata.js';
import type { ToolResult } from './result.js';

export function webSearchMetadata(policy: { defaultCount: number; maxCount: number }) {
  return {
    name: 'web_search', label: '搜索网页',
    description: '检索公开网页，返回标题、网址、站点、发布日期、来源权威度与摘要，用于获取对话和手机上没有的公开信息。需要某条结果的正文时用 web_fetch。',
    parameters: Type.Object({
      query: Type.String({ minLength: 1, maxLength: 128,
        description: '搜索词，只包含公开主题，不带个人或会话隐私，用简短关键词；需要比较不同写法时拆成同轮多次调用（会并行执行），不要把同义改写拼进一个 query。可组合 site:、-site:、lang:zh,en、after:/before:（年或 YYYY-MM-DD）、引号精确短语、-排除词。' }),
      count: Type.Optional(Type.Integer({ minimum: 1, maximum: policy.maxCount,
        description: `返回条数，默认 ${policy.defaultCount}。条数不影响计费。` })),
    }, { additionalProperties: false }),
  } satisfies ToolMetadata;
}

export const webFetchMetadata = {
  name: 'web_fetch', label: '读取网页',
  description: '抓取单个无需登录的公开网页，返回标题与 Markdown 正文；正文超过长度上限时只向模型提供开头部分并注明。',
  parameters: Type.Object({
    url: Type.String({ minLength: 1, maxLength: 8192,
      description: '完整网页地址，含主机名的 http/https 链接，通常来自 web_search 结果或用户提供；不带账号、令牌或签名参数。' }),
  }, { additionalProperties: false }),
} satisfies ToolMetadata;

const authorityLabel = (authority: number) => authority >= 3 ? '高' : authority >= 0 ? '中' : '未知';

/** 模型读不到图片：去掉图片标记只留 alt 文本，其余 Markdown 结构原样保留。 */
const slimMarkdown = (content: string) => content.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_match, alt: string) => alt);

/** 上游标题常见「A - A」形式（同一标题拼接两次）：分段全部一致时只留一段。 */
const dedupeTitle = (title: string) => {
  const parts = title.split(' - ').map(part => part.trim()).filter(Boolean);
  return parts.length > 1 && parts.every(part => part === parts[0]) ? parts[0] : title.trim();
};

/** 上游摘要开头常以「# 标题」重复字段行已有的标题：规范化后与标题完全一致才删；相似不重复的首行保留。 */
const stripHeading = (summary: string, title: string) => {
  const lines = summary.split('\n');
  const first = lines.findIndex(line => line.trim());
  if (first === -1) return '';
  const heading = dedupeTitle(lines[first].trim().replace(/^#+\s*/, ''));
  return heading === title ? lines.slice(first + 1).join('\n') : summary;
};

const entityLabels: Record<string, string> = {
  PERSON: '人名', PER: '人名', ORG: '机构', GPE: '地名', LOC: '地名', NORP: '群体',
  FAC: '设施', PRODUCT: '产品', EVENT: '事件', WORK_OF_ART: '作品', LAW: '法律',
};

/** 上游摘要含实体匿名占位符（双花括号内为「类别_哈希」）：换成类别标签，不让内部标记漏给模型。 */
const stripAnonymization = (text: string) =>
  text.replace(/\{\{([A-Z_]+)_[A-Za-z0-9]+\}\}/g, (_match, kind: string) => `[${entityLabels[kind] ?? '匿名'}]`);

/** 每条结果的模型文本：字段行、网址、清洗后的摘要；条目间由调用方用空行分隔，空摘要不追加行。 */
function searchEntry(index: number, item: WebSearchItem): string {
  const title = dedupeTitle(item.title);
  const facts = [title, item.siteName ?? '', item.date?.slice(0, 10) ?? '', `来源权威度：${authorityLabel(item.authority)}`]
    .filter(Boolean).join(' ｜ ');
  const summary = stripAnonymization(stripHeading(item.summary, title))
    .replace(/\n{3,}/g, '\n\n').trim();
  return summary ? `[${index}] ${facts}\n${item.url}\n${summary}` : `[${index}] ${facts}\n${item.url}`;
}

function failure(summary: Record<string, unknown>, error: unknown, signal?: AbortSignal): ToolResult {
  // 用户取消不是"联网失败"：单独标记，工作台据 cancelled 展示，模型也不会误以为可以重试。
  if (signal?.aborted) {
    return { isError: true, content: [{ type: 'text' as const, text: '已随任务取消。' }],
      details: { summary: { ...summary, cancelled: true } } };
  }
  const reason = error instanceof WebRequestError
    ? { code: error.code, message: error.message, retryable: error.retryable }
    : { code: 'web_tool_error', message: error instanceof Error ? error.message : String(error), retryable: false };
  return { isError: true, content: [{ type: 'text' as const, text: reason.message }],
    details: { summary: { ...summary, error: reason } } };
}

/** 联网工具：只负责声明、预算入口与结果组装；上游 HTTP 全在 WebGateway 实现里。 */
export function createWebTools(web: WebGateway, budget: WebBudget, policy: WebPolicy = harnessConfig.web): ToolDefinition[] {
  const searchMetadata = webSearchMetadata(policy.search);
  const search: ToolDefinition<typeof searchMetadata.parameters> = {
    ...searchMetadata, executionMode: 'parallel',
    async execute(toolCallId, { query, count }, signal) {
      signal?.throwIfAborted();
      const summary = { kind: 'web_search', query };
      // 本地校验先于预算预留：全空白的搜索词不消耗任务槽位，也不发上游请求。
      if (!query.trim()) return failure(summary, new WebRequestError('invalid_request', '搜索词不能只包含空白字符。', false), signal);
      const gate = budget.beforeCall(toolCallId, 'search');
      if (gate.blocked) return failure(summary, new WebRequestError(gate.blocked.code, gate.blocked.message, false), signal);
      const started = performance.now();
      try {
        const results = await web.search(query, count ?? policy.search.defaultCount, signal);
        const body = results.map((item, index) => searchEntry(index + 1, item)).join('\n\n---\n\n');
        const text = results.length
          ? `搜索：${query}（${results.length} 条结果）\n\n${body}`
          : `搜索：${query}（0 条结果）。可换关键词、减少限定条件或调整搜索语法后重试。`;
        return {
          content: [{ type: 'text' as const, text: gate.warning ? `${text}\n${gate.warning}` : text }],
          details: { summary: { ...summary, count: results.length, durationMs: Math.round(performance.now() - started),
            ...budget.counts(), results } },
        };
      } catch (error) { return failure(summary, error, signal); }
    },
  };

  const fetchTool: ToolDefinition<typeof webFetchMetadata.parameters> = {
    ...webFetchMetadata, executionMode: 'parallel',
    async execute(toolCallId, { url }, signal) {
      signal?.throwIfAborted();
      const summary = { kind: 'web_fetch', url };
      let normalized: string;
      // 本地校验先于预算预留：非法 URL 不消耗任务槽位，也不发上游请求。
      try { normalized = validateWebUrl(url); }
      catch (error) { return failure(summary, error, signal); }
      const gate = budget.beforeCall(toolCallId, 'fetch');
      if (gate.blocked) return failure(summary, new WebRequestError(gate.blocked.code, gate.blocked.message, false), signal);
      const started = performance.now();
      try {
        const page = await web.fetch(normalized, signal);
        const content = slimMarkdown(page.content);
        const sourceLength = content.length;
        const returnedLength = Math.min(sourceLength, policy.fetch.maxChars);
        const truncated = sourceLength > returnedLength;
        const text = [
          `标题：${page.title || '（无标题）'}`,
          `网址：${normalized}`,
          truncated ? `正文（共 ${sourceLength} 字符，仅向模型提供前 ${returnedLength} 字符）：` : `正文（共 ${sourceLength} 字符）：`,
          content.slice(0, returnedLength),
          ...(truncated ? ['其余正文未保留在本轮模型上下文中。需要被截断部分的信息时，换更具体的搜索词或更短的原始来源。'] : []),
          ...(gate.warning ? [gate.warning] : []),
        ].join('\n');
        return {
          content: [{ type: 'text' as const, text }],
          details: { summary: { ...summary, title: page.title, durationMs: Math.round(performance.now() - started),
            sourceLength, returnedLength, truncated, ...budget.counts() } },
        };
      } catch (error) { return failure(summary, error, signal); }
    },
  };

  return [search, fetchTool];
}
