import type { WebGateway, WebSearchItem } from '../src/web/deepseek-web.js';
import type { WebPolicy } from '../src/app/harness-config.js';

/** 测试用小额预算：便于用少量调用覆盖软警告与硬阈值。 */
export const testWebPolicy: WebPolicy = {
  searchEndpoint: 'https://search.test/', fetchEndpoint: 'https://fetch.test/',
  timeoutMs: 1000, maxResponseBytes: 4096, maxConcurrent: 2,
  search: { defaultCount: 5, maxCount: 8 }, fetch: { maxChars: 12000 },
  batch: { warnSearches: 2, warnFetches: 2 }, task: { maxSearches: 3, maxFetches: 2 },
};

export const searchItem = (overrides: Partial<WebSearchItem> = {}): WebSearchItem => ({
  title: '示例结果', url: 'https://example.com/article', siteName: 'Example', date: '2026-11-24T00:00:00+00:00',
  authority: 4, rerankScore: 2.4, summary: '面向模型的长摘要。',
  ...overrides,
});

export const stubWeb = (overrides: Partial<WebGateway> = {}): WebGateway => ({
  search: async () => [searchItem()],
  fetch: async () => ({ title: '示例页', content: '# 标题\n正文。' }),
  ...overrides,
});
