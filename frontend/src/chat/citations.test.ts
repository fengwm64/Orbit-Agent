import { describe, expect, it } from 'vitest';
import {
  buildSiteIconUrl,
  buildWebSourceIndex,
  cleanWebExcerpt,
  dedupeTitle,
  extractFetchExcerpt,
  resolveCitation,
  shortHostname,
  urlLookupKeys,
} from './citations';

describe('citations domain helpers', () => {
  it('dedupeTitle 折叠重复的 A - A 标题并保留合法的 A - B 标题', () => {
    expect(dedupeTitle('Shenzhen to host APEC 2026 - Shenzhen to host APEC 2026')).toBe('Shenzhen to host APEC 2026');
    expect(dedupeTitle('左标题 - 右标题')).toBe('左标题 - 右标题');
  });

  it('cleanWebExcerpt 清理标题行、时间戳、信息来源元信息、省略号与匿名占位符', () => {
    const placeholder = '{{' + 'PERSON_ab12' + '}}';
    const raw = [
      '# 2026年亚太经合组织领导人会议周巡礼',
      '2026 11/21 10:42:43',
      '###### 信息来源：深圳特区报 信息提供日期：2025-12-15 12:08 【字体：大中小 】',
      '...',
      `11月19日，${placeholder}在深圳主持会议并发表重要讲话。`,
      '...',
    ].join('\n');
    const cleaned = cleanWebExcerpt(raw, '2026年亚太经合组织领导人会议周巡礼');
    expect(cleaned).toBe('11月19日，[人名]在深圳主持会议并发表重要讲话。');
  });

  it('extractFetchExcerpt 从 web_fetch 正文头提取并清洗摘录', () => {
    const modelOutput = '标题：APEC 官网\n网址：https://example.com\n正文（共 20 字符）：\n# APEC 官网\n正式会议将于 11 月在深圳举行。';
    expect(extractFetchExcerpt(modelOutput, 'APEC 官网')).toBe('正式会议将于 11 月在深圳举行。');
  });

  it('urlLookupKeys 与 buildWebSourceIndex 支持精确、去 hash 与跨协议/www 匹配并合并字段', () => {
    const keys = urlLookupKeys('https://www.sz.gov.cn/cn/xxgk/post_123.html#1');
    expect(keys).toEqual([
      'https://www.sz.gov.cn/cn/xxgk/post_123.html#1',
      'https://www.sz.gov.cn/cn/xxgk/post_123.html',
      'sz.gov.cn/cn/xxgk/post_123.html',
    ]);

    const index = buildWebSourceIndex([
      { url: 'https://www.sz.gov.cn/cn/xxgk/post_123.html#1', title: '深圳政府公告', siteName: '深圳政府在线', date: '2025-12-14', summary: '短摘要' },
      { url: 'http://sz.gov.cn/cn/xxgk/post_123.html/', title: '深圳政府公告', summary: '更完整的网页正文摘录内容。' },
    ]);

    const resolved = resolveCitation('https://www.sz.gov.cn/cn/xxgk/post_123.html', 'https://www.sz.gov.cn/cn/xxgk/post_123.html', index);
    expect(resolved.matched).toBe(true);
    expect(resolved.siteName).toBe('深圳政府在线');
    expect(resolved.label).toBe('深圳政府在线');
    expect(resolved.date).toBe('2025-12-14');
    expect(resolved.summary).toBe('更完整的网页正文摘录内容。');
  });

  it('resolveCitation 区分裸网址/数字角标/显式站点标签以及未匹配链接', () => {
    const index = buildWebSourceIndex([
      { url: 'https://www.news.cn/world/apec.html', title: 'APEC 领导人会议周巡礼', siteName: '新华网', date: '2026-11-20', summary: '会议周巡礼摘要' },
    ]);

    const numeric = resolveCitation('https://www.news.cn/world/apec.html', '[1]', index);
    expect(numeric.label).toBe('新华网');

    const explicit = resolveCitation('https://www.news.cn/world/apec.html', '新华网报道', index);
    expect(explicit.label).toBe('新华网报道');
    expect(explicit.siteName).toBe('新华网');

    const unmatched = resolveCitation('https://docs.example.org/guide', 'https://docs.example.org/guide', index);
    expect(unmatched.matched).toBe(false);
    expect(unmatched.host).toBe(shortHostname('https://docs.example.org/guide'));
    expect(unmatched.label).toBe('docs.example.org');
    expect(unmatched.summary).toBeUndefined();
    expect(unmatched.iconUrl).toBe('/api/web/icon?host=docs.example.org');
  });

  it('buildSiteIconUrl 生成同源代理地址并附带有效 siteIcon，拒绝非 http 链接', () => {
    expect(buildSiteIconUrl('https://www.news.cn/a.html')).toBe('/api/web/icon?host=www.news.cn');
    expect(buildSiteIconUrl('https://www.news.cn/a.html', 'https://www.news.cn/favicon.ico')).toBe(
      '/api/web/icon?host=www.news.cn&src=https%3A%2F%2Fwww.news.cn%2Ffavicon.ico',
    );
    expect(buildSiteIconUrl('https://www.news.cn/a.html', 'javascript:alert(1)')).toBe('/api/web/icon?host=www.news.cn');
    expect(buildSiteIconUrl('mailto:test@example.com')).toBeUndefined();
  });
});
