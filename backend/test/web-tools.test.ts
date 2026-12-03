import assert from 'node:assert/strict';
import test from 'node:test';
import { createWebTools, webFetchMetadata, webSearchMetadata } from '../src/tools/web-search.js';
import { createDeepSeekWeb, validateWebUrl, WebRequestError } from '../src/web/deepseek-web.js';
import { WebBudget } from '../src/web/budget.js';
import { testWebPolicy, searchItem, stubWeb } from './web-fixtures.js';
import { summaryOf } from '../src/tools/result.js';

const context = {} as never;
const textOf = (result: { content: readonly { type: string; text?: string }[] }) =>
  result.content.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n');

test('联网工具声明：并行、无观察策略、拒绝额外参数', () => {
  const search = webSearchMetadata(testWebPolicy.search);
  for (const metadata of [search, webFetchMetadata]) {
    assert.equal((metadata.parameters as { additionalProperties?: boolean }).additionalProperties, false);
    assert(!('observation' in metadata), `${metadata.name} 不应声明观察策略`);
  }
  assert.equal((search.parameters.properties.query as { maxLength?: number }).maxLength, 128);
  assert.equal((search.parameters.properties.count as { maximum?: number }).maximum, testWebPolicy.search.maxCount);
  const [searchTool, fetchTool] = createWebTools(stubWeb(), new WebBudget(testWebPolicy), testWebPolicy);
  assert.equal(searchTool.executionMode, 'parallel');
  assert.equal(fetchTool.executionMode, 'parallel');
});

test('搜索成功：模型只看瘦身文本，权威度为粗粒度标签，details 保留原始值', async () => {
  const budget = new WebBudget(testWebPolicy);
  const [search] = createWebTools(stubWeb({
    search: async () => [
      searchItem({ title: 'A', authority: 4 }),
      searchItem({ title: 'B', siteName: null, date: null, authority: -1, rerankScore: 1.1 }),
    ],
  }), budget, testWebPolicy);
  const result = await search.execute('s1', { query: '天气' }, new AbortController().signal, undefined, context);
  const text = textOf(result);
  assert.match(text, /搜索：天气（2 条结果）/);
  assert.match(text, /\[1\] A ｜ Example ｜ 2026-11-24 ｜ 来源权威度：高/);
  assert.match(text, /\[2\] B ｜ 来源权威度：未知/);
  assert.match(text, /面向模型的长摘要。/);
  assert(!text.includes('rerank'), '模型文本不含 rerank 分数');
  const summary = summaryOf(result) as { count: number; taskSearches: number; results: { authority: number; rerankScore: number }[] };
  assert.equal(summary.count, 2);
  assert.equal(summary.taskSearches, 1);
  assert.equal(summary.results[0].authority, 4);
  assert.equal(summary.results[1].rerankScore, 1.1);
});

test('搜索 0 条结果不是错误', async () => {
  const [search] = createWebTools(stubWeb({ search: async () => [] }), new WebBudget(testWebPolicy), testWebPolicy);
  const result = await search.execute('s2', { query: '不存在' }, new AbortController().signal, undefined, context);
  assert(!result.isError);
  assert.match(textOf(result), /0 条结果/);
});

test('搜索文本清洗：标题去重、摘要去重复标题行、匿名占位符换标签、条目空行分隔', async () => {
  // 占位符用拼接构造：测试源码不出现完整字面量，避免写文件时被占位符机制替换成真实值。
  const placeholder = '{{' + 'PERSON_ab12cd' + '}}';
  const [search] = createWebTools(stubWeb({
    search: async () => [
      searchItem({
        title: 'Shenzhen to host APEC 2026 - Shenzhen to host APEC 2026',
        summary: `# Shenzhen to host APEC 2026\n\n(Xinhua) November 01, 2025\n...\nPresident ${placeholder} announced the news.\n...\n\n\nFull story follows.`,
      }),
      searchItem({ title: '另一条', summary: '普通摘要。' }),
    ],
  }), new WebBudget(testWebPolicy), testWebPolicy);
  const result = await search.execute('s1', { query: 'q' }, new AbortController().signal, undefined, context);
  const text = textOf(result);
  assert.match(text, /\[1\] Shenzhen to host APEC 2026 ｜ Example/);
  assert(!text.includes('APEC 2026 - Shenzhen'), '「A - A」标题只保留一份');
  assert(!text.includes('# Shenzhen'), '摘要开头的标题行去掉');
  assert(!text.includes(placeholder), '匿名占位符不进模型文本');
  assert.match(text, /\[人名\]/);
  assert.match(text, /\n\n---\n\n\[2\] 另一条/, '条目之间用 --- 分隔');
  assert(!/\n{3,}/.test(text), '摘要内连续空行压缩为一个');
  const raw = summaryOf(result) as { results: { title: string; summary: string }[] };
  assert.match(raw.results[0].title, / - /, 'details 保留原始标题');
  assert(raw.results[0].summary.includes(placeholder), 'details 保留原始摘要');
});

test('搜索清洗边界：相似不重复的首行保留、合法「A - B」标题保留、空摘要不留尾随空行', async () => {
  const [search] = createWebTools(stubWeb({
    search: async () => [
      searchItem({ title: 'Apple Intelligence', summary: '# Apple Intelligence is coming to China\n后续正文。' }),
      searchItem({ title: '左标题 - 右标题', summary: '普通摘要。' }),
      searchItem({ title: '空摘要条目', summary: '   ' }),
    ],
  }), new WebBudget(testWebPolicy), testWebPolicy);
  const text = textOf(await search.execute('s1', { query: 'q' }, new AbortController().signal, undefined, context));
  assert.match(text, /# Apple Intelligence is coming to China/, '首行相似但不等于标题时保留原行');
  assert.match(text, /\[2\] 左标题 - 右标题 ｜/, '合法「A - B」标题不去重');
  assert.match(text, /\[3\] 空摘要条目 ｜ Example/, '空摘要仍有字段行与网址');
  assert(!/\n{3,}/.test(text), '空摘要不产生连续空行');
  assert(!text.endsWith('\n'), '整体文本不以换行结尾');
});

test('抓取成功：图片只留 alt，正文与截断字段正确', async () => {
  const [, fetchTool] = createWebTools(stubWeb({
    fetch: async () => ({ title: '页面', content: '前文 ![示意图](https://x.test/a.png) 后文 ![](https://x.test/b.png)' }),
  }), new WebBudget(testWebPolicy), testWebPolicy);
  const result = await fetchTool.execute('f1', { url: 'https://example.com/a' }, new AbortController().signal, undefined, context);
  const text = textOf(result);
  assert.match(text, /标题：页面/);
  assert.match(text, /前文 示意图 后文/);
  assert(!text.includes('x.test'), '图片链接不进模型文本');
  const summary = summaryOf(result) as { sourceLength: number; returnedLength: number; truncated: boolean };
  assert.equal(summary.truncated, false);
  assert.equal(summary.sourceLength, summary.returnedLength);
});

test('抓取截断：只提供前 maxChars 字符并注明', async () => {
  const policy = { ...testWebPolicy, fetch: { maxChars: 10 } };
  const [, fetchTool] = createWebTools(stubWeb({
    fetch: async () => ({ title: '', content: 'abcdefghijklmnopqrstuvwxyz' }),
  }), new WebBudget(policy), policy);
  const result = await fetchTool.execute('f2', { url: 'https://example.com/a' }, new AbortController().signal, undefined, context);
  const text = textOf(result);
  assert.match(text, /共 26 字符，仅向模型提供前 10 字符/);
  assert.match(text, /abcdefghij/);
  assert(!text.includes('klmnopqrst'), '截断后内容不进入模型文本');
  assert.equal((summaryOf(result) as { truncated: boolean }).truncated, true);
});

test('非法 URL 不发请求也不消耗任务槽位', async () => {
  let calls = 0;
  const budget = new WebBudget(testWebPolicy);
  const [, fetchTool] = createWebTools(stubWeb({ fetch: async () => { calls++; return { title: '', content: '' }; } }),
    budget, testWebPolicy);
  for (const url of ['ftp://example.com', 'http://localhost/x', 'http://127.0.0.1/x', 'http://192.168.1.1/x',
    'http://[::1]/x', 'http://[fc00::1]/x', 'http://[fe80::1]/x', 'http://[::ffff:127.0.0.1]/x', 'http://user:pw@example.com']) {
    const result = await fetchTool.execute('f3', { url }, new AbortController().signal, undefined, context);
    assert.equal(result.isError, true, url);
    assert.equal((summaryOf(result) as { error: { code: string } }).error.code, 'invalid_request', url);
  }
  assert.equal(calls, 0);
  assert.equal(budget.counts().taskFetches, 0);
  // 公网 IPv6 字面量不被误伤。
  assert.equal(validateWebUrl('http://[2606:4700:4700::1111]/x'), 'http://[2606:4700:4700::1111]/x');
});

test('空白搜索词：本地拒绝，不占槽位不发请求', async () => {
  let calls = 0;
  const budget = new WebBudget(testWebPolicy);
  const [search] = createWebTools(stubWeb({ search: async () => { calls++; return []; } }), budget, testWebPolicy);
  const result = await search.execute('sq', { query: '   ' }, new AbortController().signal, undefined, context);
  assert.equal(result.isError, true);
  assert.equal((summaryOf(result) as { error: { code: string } }).error.code, 'invalid_request');
  assert.equal(calls, 0);
  assert.equal(budget.counts().taskSearches, 0);
});

test('批次提醒落在第一个实际获准的调用：首条非法不带走提醒', async () => {
  const events: unknown[] = [];
  const policy = { ...testWebPolicy, batch: { warnSearches: 2, warnFetches: 1 } };
  const budget = new WebBudget(policy, (event, fields) => events.push({ event, ...fields }));
  budget.onEvent({ type: 'message_end', message: { role: 'assistant',
    content: ['f1', 'f2'].map(id => ({ type: 'toolCall', id, name: 'web_fetch', arguments: { url: 'https://example.com/x' } })) } } as never);
  const [, fetchTool] = createWebTools(stubWeb(), budget, policy);
  const invalid = await fetchTool.execute('f1', { url: 'http://127.0.0.1/x' }, new AbortController().signal, undefined, context);
  assert(!textOf(invalid).includes('预算提醒'));
  const valid = await fetchTool.execute('f2', { url: 'https://example.com/x' }, new AbortController().signal, undefined, context);
  assert.match(textOf(valid), /预算提醒/);
  const warnings = events.filter(item => (item as { event?: string }).event === 'harness_context') as { kind?: string; meta?: { warningCallId?: string } }[];
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].kind, 'web_budget');
  assert.equal(warnings[0].meta?.warningCallId, 'f2', '诊断事件按实际认领的调用归因');
});

test('批次提醒：首条被硬挡后，后续另一类获准调用拿到提醒', async () => {
  const events: unknown[] = [];
  const policy = { ...testWebPolicy, batch: { warnSearches: 1, warnFetches: 1 }, task: { maxSearches: 1, maxFetches: 5 } };
  const budget = new WebBudget(policy, (event, fields) => events.push({ event, ...fields }));
  const [search, fetchTool] = createWebTools(stubWeb(), budget, policy);
  // 先用掉搜索额度，再登记一批 [搜索, 抓取]。
  await search.execute('pre', { query: 'q' }, new AbortController().signal, undefined, context);
  budget.onEvent({ type: 'message_end', message: { role: 'assistant',
    content: [{ type: 'toolCall', id: 's1', name: 'web_search', arguments: { query: 'q' } },
      { type: 'toolCall', id: 's2', name: 'web_search', arguments: { query: 'q' } },
      { type: 'toolCall', id: 'f1', name: 'web_fetch', arguments: { url: 'https://example.com/x' } }] } } as never);
  const blocked = await search.execute('s1', { query: 'q' }, new AbortController().signal, undefined, context);
  assert.equal((summaryOf(blocked) as { error: { code: string } }).error.code, 'budget_exhausted');
  const fetched = await fetchTool.execute('f1', { url: 'https://example.com/x' }, new AbortController().signal, undefined, context);
  assert(!fetched.isError, '另一类调用仍获准');
  assert.match(textOf(fetched), /预算提醒/);
  const contextEvents = events.filter(item => (item as { event?: string }).event === 'harness_context') as { kind?: string; meta?: Record<string, unknown> }[];
  // 硬挡与软提醒都留 harness_context 事件：注入模型上下文的预算干预可追溯。
  assert.deepEqual(contextEvents.map(item => item.kind), ['web_budget_block', 'web_budget']);
  assert.deepEqual(contextEvents[0].meta, { toolKind: 'search', used: 1, limit: 1 });
  assert.equal(contextEvents[1].meta?.warningCallId, 'f1', '首条硬挡时提醒归因到实际获准的另一类调用');
});

test('批次软预算：超过参考规模只警告不拦截，警告只落在源序第一个结果', async () => {
  const events: unknown[] = [];
  const budget = new WebBudget(testWebPolicy, (event, fields) => events.push({ event, ...fields }));
  // 一条 assistant 消息里 3 个搜索（testWebPolicy.batch.warnSearches = 2）。
  budget.onEvent({ type: 'message_end', message: { role: 'assistant',
    content: ['s1', 's2', 's3'].map(id => ({ type: 'toolCall', id, name: 'web_search', arguments: { query: 'q' } })) } } as never);
  const [search] = createWebTools(stubWeb(), budget, testWebPolicy);
  const first = await search.execute('s1', { query: 'q' }, new AbortController().signal, undefined, context);
  const second = await search.execute('s2', { query: 'q' }, new AbortController().signal, undefined, context);
  assert.match(textOf(first), /预算提醒：这一轮包含 3 次搜索、0 次抓取/);
  assert(!textOf(second).includes('预算提醒'), '警告只出现一次');
  const warning = events.find(item => (item as { event?: string }).event === 'harness_context') as
    | { kind?: string; text?: string; summary?: string; meta?: { batchSearches?: number; warningCallId?: string } }
    | undefined;
  assert(warning);
  assert.equal(warning.kind, 'web_budget');
  assert.equal(warning.summary, '搜索 ×3 抓取 ×0');
  assert.match(warning.text ?? '', /预算提醒：这一轮包含 3 次搜索/);
  assert.equal(warning.meta?.batchSearches, 3);
  assert.equal(warning.meta?.warningCallId, 's1');
});

test('任务硬阈值：到顶后不执行上游，提示基于已有结果作答；新任务重置', async () => {
  let calls = 0;
  const budget = new WebBudget(testWebPolicy); // maxSearches = 3
  const [search] = createWebTools(stubWeb({ search: async () => { calls++; return [searchItem()]; } }), budget, testWebPolicy);
  for (const id of ['a', 'b', 'c']) await search.execute(id, { query: 'q' }, new AbortController().signal, undefined, context);
  assert.equal(calls, 3);
  const blocked = await search.execute('d', { query: 'q' }, new AbortController().signal, undefined, context);
  assert.equal(calls, 3, '到顶后不再发请求');
  assert.equal(blocked.isError, true);
  const summary = summaryOf(blocked) as { error: { code: string; retryable: boolean } };
  assert.equal(summary.error.code, 'budget_exhausted');
  assert.equal(summary.error.retryable, false);
  assert.match(textOf(blocked), /已发起 3\/3 次网页搜索/);
  budget.resetTask();
  const again = await search.execute('e', { query: 'q' }, new AbortController().signal, undefined, context);
  assert.equal(calls, 4);
  assert(!again.isError);
});

test('取消中的请求不伪装成联网失败', async () => {
  const controller = new AbortController();
  const [, fetchTool] = createWebTools(stubWeb({
    fetch: (_url, signal) => new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  }), new WebBudget(testWebPolicy), testWebPolicy);
  const pending = fetchTool.execute('f9', { url: 'https://example.com/a' }, controller.signal, undefined, context);
  controller.abort(new Error('用户停止了任务。'));
  const result = await pending;
  assert.equal(result.isError, true);
  assert.equal((summaryOf(result) as { cancelled?: boolean }).cancelled, true);
  assert.match(textOf(result), /已随任务取消/);
});

test('DeepSeek 客户端：请求头、need_content 与错误映射', async () => {
  const seen: { headers?: HeadersInit; body?: string; count: number } = { count: 0 };
  const respond = (status: number, payload: unknown) => async (_input: unknown, init?: RequestInit) => {
    seen.count++;
    seen.headers = init?.headers;
    seen.body = String(init?.body);
    return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
  };
  const make = (fetchFn: typeof fetch) => createDeepSeekWeb({ ...testWebPolicy, apiKey: 'test-key', fetchFn });

  let web = make(respond(200, { results: [] }));
  assert.deepEqual(await web.search('q', 5), []);
  const headers = new Headers(seen.headers);
  assert.equal(headers.get('authorization'), 'Bearer test-key');
  assert.deepEqual(JSON.parse(seen.body!), { query: 'q', count: 5, need_content: false });

  const expectError = async (status: number, code: string, retryable: boolean, payload: unknown = { error: { message: 'bad' } }) => {
    web = make(respond(status, payload));
    seen.count = 0;
    const error = await web.search('q', 5).then(() => { throw new Error('应失败'); }, (error: unknown) => error) as WebRequestError;
    assert(error instanceof WebRequestError);
    assert.equal(error.code, code);
    assert.equal(error.retryable, retryable);
    assert.equal(seen.count, 1, '不自动重试');
  };
  await expectError(401, 'unauthorized', false);
  await expectError(402, 'insufficient_balance', false);
  await expectError(429, 'rate_limited', true);
  await expectError(500, 'upstream_error', true);
  await expectError(404, 'unavailable', false);
  await expectError(200, 'protocol_error', false, { nope: true });

  web = make(respond(200, {
    results: [{ title: 'T', url: 'https://example.com', site_name: 'Ex', date: '2026-11-24', authority: 4, rerank_score: 1.5, summary: '长摘要', snippet: '简短片段', site_icon: 'https://example.com/favicon.ico' }],
  }));
  const searchItems = await web.search('q', 5);
  assert.equal(searchItems[0].snippet, '简短片段');
  assert.equal(searchItems[0].siteIcon, 'https://example.com/favicon.ico');

  const [searchWithSnippet] = createWebTools({ search: async () => searchItems, fetch: async () => ({ title: '', content: '' }) }, new WebBudget(testWebPolicy), testWebPolicy);
  const snippetResult = await searchWithSnippet.execute('s-snip', { query: 'q' }, new AbortController().signal, undefined, context);
  assert(!textOf(snippetResult).includes('简短片段'), 'snippet 不进入模型文本');
  assert(!textOf(snippetResult).includes('favicon.ico'), 'siteIcon 不进入模型文本');
  assert.equal((summaryOf(snippetResult) as { results: { snippet?: string; siteIcon?: string }[] }).results[0].snippet, '简短片段');
  assert.equal((summaryOf(snippetResult) as { results: { snippet?: string; siteIcon?: string }[] }).results[0].siteIcon, 'https://example.com/favicon.ico');

  web = make(respond(200, { title: 't', content: 'c' }));
  assert.deepEqual(await web.fetch('https://example.com'), { title: 't', content: 'c' });
});

test('响应体超限与本地超时', async () => {
  const big = 'x'.repeat(testWebPolicy.maxResponseBytes + 1);
  const oversized = createDeepSeekWeb({ ...testWebPolicy, apiKey: 'k',
    fetchFn: async () => new Response(big, { status: 200, headers: { 'content-length': String(big.length) } }) });
  await assert.rejects(oversized.search('q', 1), (error: unknown) => error instanceof WebRequestError && error.code === 'response_too_large');

  const slow = createDeepSeekWeb({ ...testWebPolicy, timeoutMs: 30, apiKey: 'k',
    fetchFn: (_input, init) => new Promise((_, reject) => {
      const requestSignal = init?.signal;
      // AbortSignal.timeout 的定时器是 unref 的；用一个可清除的长定时器撑住事件循环，等待客户端先超时中止。
      const keepAlive = setTimeout(() => reject(new Error('服务端响应过慢')), 1000);
      requestSignal?.addEventListener('abort', () => { clearTimeout(keepAlive); reject(requestSignal.reason); }, { once: true });
    }) });
  await assert.rejects(slow.search('q', 1), (error: unknown) => error instanceof WebRequestError && error.code === 'timeout');

  // 响应已返回、正文流挂起：读取期间超时仍映射为可重试的 timeout，而不是 protocol_error。
  const stalled = createDeepSeekWeb({ ...testWebPolicy, timeoutMs: 30, apiKey: 'k',
    fetchFn: (_input, init) => {
      const requestSignal = init?.signal;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const keepAlive = setTimeout(() => controller.enqueue(new TextEncoder().encode('永远不会到达')), 5000);
          requestSignal?.addEventListener('abort', () => { clearTimeout(keepAlive); controller.error(requestSignal.reason); }, { once: true });
        },
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    } });
  const error = await stalled.search('q', 1).then(() => { throw new Error('应失败'); }, (caught: unknown) => caught) as WebRequestError;
  assert(error instanceof WebRequestError);
  assert.equal(error.code, 'timeout');
  assert.equal(error.retryable, true);
});

test('非 JSON 错误正文按状态码分类，不误判 protocol_error', async () => {
  const make = (status: number) => createDeepSeekWeb({ ...testWebPolicy, apiKey: 'k',
    fetchFn: async () => new Response('<html>down</html>', { status }) });
  for (const [status, code, retryable] of [[500, 'upstream_error', true], [504, 'upstream_error', true], [404, 'unavailable', false]] as const) {
    const error = await make(status).search('q', 1).then(() => { throw new Error('应失败'); }, (caught: unknown) => caught) as WebRequestError;
    assert(error instanceof WebRequestError);
    assert.equal(error.code, code, String(status));
    assert.equal(error.retryable, retryable, String(status));
  }
});

test('并发闸：超出上限排队，取消排队请求不再发出', async () => {
  let active = 0, maxActive = 0, started = 0;
  const web = createDeepSeekWeb({ ...testWebPolicy, maxConcurrent: 2, apiKey: 'k',
    fetchFn: () => new Promise<Response>(resolve => {
      started++;
      active++;
      maxActive = Math.max(maxActive, active);
      setTimeout(() => { active--; resolve(new Response('{"results":[]}', { status: 200 })); }, 25);
    }) });
  const controller = new AbortController();
  const first = web.search('1', 1, controller.signal);
  const second = web.search('2', 1, controller.signal);
  const third = web.search('3', 1, controller.signal);
  controller.abort(new Error('stop'));
  await assert.rejects(third);
  await Promise.all([first, second]);
  assert.equal(maxActive, 2);
  assert.equal(started, 2, '排队中的请求在取消后不再发出');
});
