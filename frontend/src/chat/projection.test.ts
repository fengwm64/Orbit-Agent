import { describe, expect, it } from 'vitest';
import { buildReplyBlocks, describeArgs, projectEvents, toolLabels } from './projection';
import type { WorkspaceEvent } from '../app/types';

const event = (sequence: number, name: string, fields: Record<string, unknown> = {}): WorkspaceEvent => ({
  sequence, event: name, timestamp: new Date(sequence * 1000).toISOString(), taskId: 'task-1', ...fields,
});
const observation = { id: 'call-1', observationId: 'obs-1', capturedAt: new Date(6000).toISOString(), image: { width: 500, height: 1000 } };

describe('conversation projection', () => {
  it('归组流式回复、工具、观察、点击与统计', () => {
    const result = projectEvents([
      event(1, 'user_message', { text: '观察并点击' }),
      event(2, 'task_started'),
      event(3, 'turn_start'),
      event(4, 'assistant_delta', { messageId: 'm1', delta: '先观察' }),
      event(5, 'assistant_message', { messageId: 'm1', text: '先观察', stopReason: 'toolUse', usage: { input: 10, cacheRead: 4 } }),
      event(6, 'tool_execution_start', { tool: 'phone_observe', toolCallId: 'call-1', args: {} }),
      event(7, 'tool_execution_end', { tool: 'phone_observe', toolCallId: 'call-1', result: { kind: 'phone_observation' }, observation }),
      event(8, 'tool_execution_start', { tool: 'phone_tap', toolCallId: 'call-2', args: { observationId: 'obs-1', x: 100, y: 200 } }),
      event(9, 'tool_execution_end', { tool: 'phone_tap', toolCallId: 'call-2', result: { status: 'completed' } }),
      event(10, 'assistant_message', { messageId: 'm2', text: '已完成', stopReason: 'stop' }),
      event(11, 'task_completed', { turns: 1, toolCalls: 2, toolErrors: 0, durationMs: 1200 }),
    ]);
    expect(result.turns).toBe(1);
    expect(result.calls).toBe(2);
    expect(result.cache).toBe(4);
    expect(result.items.map(item => item.type)).toEqual(['user', 'reply']);
    const reply = result.items[1].type === 'reply' ? result.items[1].reply : undefined;
    expect(reply?.state).toBe('completed');
    expect(reply?.segments.filter(segment => segment.type === 'tool')).toHaveLength(2);
    expect(result.taps['obs-1'][0]).toMatchObject({ x: 100, y: 200, status: 'ok' });
    expect(reply?.segments.filter(segment => segment.type === 'message').at(-1)).toMatchObject({ message: { text: '已完成', archived: false } });
  });

  it('工具调用摘要展示滚动与拖拽语义参数而非原因', () => {
    expect(describeArgs('phone_scroll', { reason: '继续读', direction: 'up', distance: 0.5 })).toBe('向上滚动 0.5 屏');
    expect(describeArgs('phone_drag', { reason: '调亮度', holdMs: 200, durationMs: 500 })).toBe('按住 200 ms，拖动 500 ms');
  });

  it('任务卡采用最新成功快照，保留受阻状态且不泄漏到下一任务', () => {
    const plan = { kind: 'task_snapshot', revision: 1, objective: '整理图标', steps: [
      { id: 'move', title: '移动图标', status: 'in_progress' },
      { id: 'verify', title: '核验文件夹', status: 'pending' },
    ] };
    const blocked = { ...plan, revision: 2, steps: [
      { ...plan.steps[0], status: 'blocked', evidence: '列表尚未加载' }, plan.steps[1],
    ] };
    const { items } = projectEvents([
      event(1, 'user_message', { text: '整理图标' }),
      event(2, 'tool_execution_end', { tool: 'task_plan', toolCallId: 'plan', result: plan }),
      event(3, 'tool_execution_end', { tool: 'task_progress', toolCallId: 'blocked', result: blocked }),
      event(4, 'tool_execution_end', { tool: 'task_progress', toolCallId: 'bad', isError: true, result: plan }),
      event(5, 'user_message', { taskId: 'task-2', text: '新任务' }),
      event(6, 'task_started', { taskId: 'task-2' }),
    ]);
    const replies = items.flatMap(item => item.type === 'reply' ? [item.reply] : []);
    expect(replies[0].taskState?.steps).toEqual(blocked.steps);
    expect(replies[1].taskState).toBeUndefined();
  });

  it('rewind 只保留活动分支，并继续处理 rewind 后的事件', () => {
    const result = projectEvents([
      event(1, 'user_message', { text: '旧分支' }),
      event(2, 'task_completed', { turns: 1, toolCalls: 0, durationMs: 10 }),
      event(3, 'user_message', { text: '待替换', taskId: 'task-2' }),
      event(4, 'history_rewound', { beforeSequence: 3 }),
      event(5, 'user_message', { text: '新分支', taskId: 'task-3' }),
      event(6, 'assistant_message', { messageId: 'new', text: '新回复', taskId: 'task-3' }),
    ]);
    expect(result.items.filter(item => item.type === 'user').map(item => item.text)).toEqual(['旧分支', '新分支']);
    expect(result.items.some(item => item.type === 'reply' && item.reply.segments.some(segment => segment.type === 'message' && segment.message.text === '新回复'))).toBe(true);
  });

  it('重启中断结束流式状态并保留明确提示', () => {
    const result = projectEvents([
      event(1, 'user_message', { text: '长任务' }),
      event(2, 'assistant_delta', { messageId: 'm1', delta: '执行到一半' }),
      event(3, 'task_interrupted', { message: '服务重启导致中断' }),
    ]);
    const reply = result.items[1].type === 'reply' ? result.items[1].reply : undefined;
    expect(reply?.state).toBe('interrupted');
    expect(reply?.note).toContain('服务重启');
    expect(reply?.segments[0]).toMatchObject({ message: { streaming: false } });
  });

  it('stopReason=toolUse 的消息保留在片段中并记录思考内容，交替工具可见', () => {
    const result = projectEvents([
      event(1, 'user_message', { text: '观察并点击' }),
      event(2, 'task_started'),
      event(3, 'assistant_delta', { messageId: 'm1', delta: '先观察' }),
      event(4, 'assistant_message', { messageId: 'm1', text: '先观察', thinking: '需要先看屏幕', stopReason: 'toolUse' }),
      event(5, 'tool_execution_start', { tool: 'phone_observe', toolCallId: 'call-1', args: {} }),
      event(6, 'tool_execution_end', { tool: 'phone_observe', toolCallId: 'call-1', result: {} }),
      event(7, 'assistant_message', { messageId: 'm2', text: '最终回答', stopReason: 'stop' }),
    ]);
    const reply = result.items[1].type === 'reply' ? result.items[1].reply : undefined;
    const messages = reply?.segments.filter(segment => segment.type === 'message')
      .map(segment => segment.type === 'message' ? segment.message : undefined);
    expect(messages).toHaveLength(2);
    expect(messages?.[0]).toMatchObject({ text: '先观察', thinking: '需要先看屏幕', archived: true });
    expect(messages?.[1]).toMatchObject({ text: '最终回答', archived: false });
    // 事件顺序保留：消息与工具段在 segments 中交错
    expect(reply?.segments.map(segment => segment.type)).toEqual(['message', 'tool', 'message']);
  });

  it('收集 web_search 与 web_fetch 来源到 webSources，忽略失败调用与回退分支', () => {
    const result = projectEvents([
      event(1, 'user_message', { text: '旧查询' }),
      event(2, 'tool_execution_end', {
        tool: 'web_search',
        toolCallId: 'old',
        result: { kind: 'web_search', results: [{ title: '旧来源', url: 'https://old.test/a', siteName: 'Old', summary: '旧摘要' }] },
      }),
      event(3, 'history_rewound', { beforeSequence: 1 }),
      event(4, 'user_message', { text: '新查询', taskId: 'task-2' }),
      event(5, 'tool_execution_end', {
        tool: 'web_search',
        toolCallId: 's1',
        taskId: 'task-2',
        result: {
          kind: 'web_search',
          results: [
            { title: 'APEC 报道', url: 'https://www.news.cn/apec.html#1', siteName: '新华网', siteIcon: 'https://www.news.cn/favicon.ico', date: '2026-11-20T00:00:00Z', snippet: '简短摘要', summary: '长摘要' },
            { title: '纯摘要条目', url: 'https://example.com/only-summary', siteName: 'Example', summary: '回退到 summary。' },
          ],
        },
      }),
      event(6, 'tool_execution_end', {
        tool: 'web_search',
        toolCallId: 's-err',
        taskId: 'task-2',
        isError: true,
        result: { kind: 'web_search', results: [{ title: '错误来源', url: 'https://err.test/a' }] },
      }),
      event(7, 'tool_execution_end', {
        tool: 'web_fetch',
        toolCallId: 'f1',
        taskId: 'task-2',
        result: { kind: 'web_fetch', url: 'https://example.com/fetched', title: '抓取页' },
        modelOutput: { text: '标题：抓取页\n网址：https://example.com/fetched\n正文（共 12 字符）：\n这是抓取到的正文内容。', images: 0 },
      }),
    ]);

    expect(result.webSources.get('https://old.test/a')).toBeUndefined();
    expect(result.webSources.get('https://err.test/a')).toBeUndefined();
    expect(result.webSources.get('https://www.news.cn/apec.html')).toMatchObject({
      siteName: '新华网',
      siteIcon: 'https://www.news.cn/favicon.ico',
      date: '2026-11-20',
      summary: '简短摘要',
    });
    expect(result.webSources.get('https://example.com/only-summary')?.summary).toBe('回退到 summary。');
    expect(result.webSources.get('https://example.com/fetched')).toMatchObject({
      title: '抓取页',
      summary: '这是抓取到的正文内容。',
    });
  });

  it('投影 browser 与 phone 会话卡片及最新环境观察', () => {
    const browserObs = {
      id: 'b-1', observationId: 'obs-b1', capturedAt: new Date(3000).toISOString(),
      kind: 'browser' as const, url: 'https://www.baidu.com', title: '百度一下，你就知道',
      image: { width: 1280, height: 720 },
    };
    const phoneObs = {
      id: 'p-1', observationId: 'obs-p1', capturedAt: new Date(5000).toISOString(),
      kind: 'phone' as const, image: { width: 540, height: 1200 },
    };
    const result = projectEvents([
      event(1, 'user_message', { text: '查网页并看手机' }),
      event(2, 'tool_execution_start', { tool: 'browser_observe', toolCallId: 'b-1', args: { url: 'https://www.baidu.com' } }),
      event(3, 'tool_execution_end', { tool: 'browser_observe', toolCallId: 'b-1', result: { kind: 'browser_observation' }, observation: browserObs }),
      event(4, 'tool_execution_start', { tool: 'phone_observe', toolCallId: 'p-1', args: {} }),
      event(5, 'tool_execution_end', { tool: 'phone_observe', toolCallId: 'p-1', result: { kind: 'phone_observation' }, observation: phoneObs }),
      event(6, 'task_completed', { turns: 1, toolCalls: 2, toolErrors: 0, durationMs: 800 }),
    ]);
    const reply = result.items[1].type === 'reply' ? result.items[1].reply : undefined;
    expect(reply?.environments).toHaveLength(2);
    expect(reply?.environments?.[0]).toMatchObject({
      environment: 'browser',
      status: 'done',
      toolCalls: 1,
      url: 'https://www.baidu.com',
      title: '百度一下，你就知道',
    });
    expect(reply?.environments?.[1]).toMatchObject({
      environment: 'phone',
      status: 'done',
      toolCalls: 1,
    });
    expect(result.latestBrowserObservation?.observationId).toBe('obs-b1');
    expect(result.latestPhoneObservation?.observationId).toBe('obs-p1');
  });

  it('为所有 computer、browser 和 artifact 工具提供中文标签与参数摘要', () => {
    const tools = [
      'browser_observe', 'browser_act',
      'computer_bash', 'computer_read', 'computer_write', 'computer_edit', 'computer_ls', 'computer_find', 'computer_grep',
      'artifact_save', 'artifact_use',
    ];
    for (const name of tools) {
      expect(toolLabels[name]).toBeTruthy();
      expect(toolLabels[name]).not.toBe(name);
    }
    expect(describeArgs('computer_bash', { command: 'python3 report.py' })).toBe('python3 report.py');
    expect(describeArgs('computer_write', { path: 'report.md', content: 'a\nb\nc' })).toBe('report.md · 3 行');
    expect(describeArgs('computer_edit', { path: 'app.ts' })).toBe('app.ts');
    expect(describeArgs('browser_act', { action: 'navigate', url: 'https://example.com' })).toBe('访问 example.com');
    expect(describeArgs('browser_act', { commands: [{ command: 'click', target: 'e12' }] })).toBe('点击元素 e12');
    expect(describeArgs('browser_act', { commands: [{ command: 'click', target: 'e12' }], observe: 'both' })).toBe('点击元素 e12 · 请求快照和截图');
    expect(describeArgs('browser_act', { commands: [{ command: 'click', target: 'e12' }], observe: 'snapshot' })).toBe('点击元素 e12 · 请求快照');
    expect(describeArgs('browser_act', { commands: [{ command: 'click', target: 'e12' }], observe: 'none' })).toBe('点击元素 e12 · 跳过补采');
    expect(describeArgs('browser_act', { commands: [{ command: 'navigate', url: 'https://example.com' }, { command: 'click', target: 'e1' }], observe: 'both' })).toBe('访问 example.com 等 2 步 · 请求快照和截图');
    expect(describeArgs('artifact_save', { browserDownload: 'raw.pdf', fileName: '目录.pdf' })).toBe('目录.pdf');
    expect(describeArgs('artifact_save', { browserDownload: 'raw.pdf' })).toBe('raw.pdf');
    expect(describeArgs('artifact_save', { computerPath: '/workspace/a.txt' })).toBe('/workspace/a.txt');
    expect(describeArgs('artifact_save', { phoneObservationId: 'obs-1' })).toBe('obs-1');
    expect(describeArgs('artifact_deliver', { computerPath: '/workspace/a.txt', fileName: '报告.txt', title: '交付标题' })).toBe('报告.txt');
    expect(describeArgs('artifact_deliver', { artifactId: 'art-1', title: '交付标题' })).toBe('交付标题');
    expect(describeArgs('artifact_deliver', { browserDownload: 'down.zip' })).toBe('down.zip');
    expect(describeArgs('artifact_deliver', { artifactId: 'art-1' })).toBe('art-1');

    // M2 新增工具标签与参数摘要
    for (const name of ['task_send', 'task_resume', 'task_group', 'report_deliver_markdown']) {
      expect(toolLabels[name]).toBeTruthy();
      expect(toolLabels[name]).not.toBe(name);
    }
    expect(describeArgs('task_send', { taskId: 'sub-1', type: 'steer', text: '补充价格表' })).toBe('实时纠偏 · sub-1 · 「补充价格表」');
    expect(describeArgs('task_resume', { taskId: 'sub-1', instruction: '继续对比欧美区' })).toBe('sub-1 · 继续对比欧美区');
    expect(describeArgs('task_group', { action: 'seal', title: '比价组' })).toBe('封口等待汇聚 · 比价组');
    expect(describeArgs('report_deliver_markdown', { title: '竞品分析报告.md' })).toBe('竞品分析报告.md');
  });

  it('buildReplyBlocks 按时间顺序切分交错的 thinking/tool → text → tool → final text 与块级环境气泡', () => {
    const browserObs = {
      id: 'b-1', observationId: 'obs-b1', capturedAt: new Date(5000).toISOString(),
      kind: 'browser' as const, url: 'https://example.com', title: 'Example',
      image: { width: 1280, height: 632 },
    };
    const phoneObs = {
      id: 'p-1', observationId: 'obs-p1', capturedAt: new Date(9000).toISOString(),
      kind: 'phone' as const, image: { width: 540, height: 1200 },
    };
    const result = projectEvents([
      event(1, 'user_message', { text: '查网页再操作手机' }),
      event(2, 'task_started'),
      event(3, 'assistant_message', { messageId: 'm1', thinking: '先打开网页', text: '我先查看网页内容。', stopReason: 'toolUse' }),
      event(4, 'tool_execution_start', { tool: 'browser_observe', toolCallId: 'b-1', args: { url: 'https://example.com' } }),
      event(5, 'tool_execution_end', { tool: 'browser_observe', toolCallId: 'b-1', result: { kind: 'browser_observation' }, observation: browserObs }),
      event(6, 'assistant_message', { messageId: 'm2', thinking: '网页已看，切到手机', text: '网页信息已确认，接下来看手机。', stopReason: 'toolUse' }),
      event(7, 'tool_execution_start', { tool: 'phone_observe', toolCallId: 'p-1', args: {} }),
      event(8, 'tool_execution_end', { tool: 'phone_observe', toolCallId: 'p-1', result: { kind: 'phone_observation' }, observation: phoneObs }),
      event(9, 'assistant_message', { messageId: 'm3', text: '全部完成了。', stopReason: 'stop' }),
      event(10, 'task_completed', { turns: 3, toolCalls: 2, toolErrors: 0, durationMs: 2000 }),
    ]);

    const reply = result.items[1].type === 'reply' ? result.items[1].reply : undefined;
    expect(reply).toBeDefined();
    const blocks = buildReplyBlocks(reply!);

    expect(blocks.map(b => b.kind)).toEqual(['process', 'text', 'process', 'text', 'process', 'text']);
    expect(blocks[0]).toMatchObject({ kind: 'process', environments: [], items: [{ kind: 'thinking', text: '先打开网页' }] });
    expect(blocks[1]).toMatchObject({ kind: 'text', message: { text: '我先查看网页内容。' } });
    expect(blocks[2]).toMatchObject({
      kind: 'process',
      items: [
        { kind: 'tool', card: { tool: 'browser_observe' } },
        { kind: 'thinking', text: '网页已看，切到手机' },
      ],
      environments: [{ environment: 'browser', toolCalls: 1, url: 'https://example.com', title: 'Example' }],
    });
    expect(blocks[3]).toMatchObject({ kind: 'text', message: { text: '网页信息已确认，接下来看手机。' } });
    expect(blocks[4]).toMatchObject({
      kind: 'process',
      items: [{ kind: 'tool', card: { tool: 'phone_observe' } }],
      environments: [{ environment: 'phone', toolCalls: 1 }],
    });
    expect(blocks[5]).toMatchObject({ kind: 'text', message: { text: '全部完成了。' } });
  });

  it('无图 browser_act 不顶掉浏览器气泡与抽屉已有的含图预览观察', () => {
    const withImage = {
      id: 'b-img', observationId: 'obs-img', capturedAt: new Date(5000).toISOString(),
      kind: 'browser' as const, url: 'https://example.com/list', title: '列表页',
      image: { width: 1280, height: 720 }, screenshotAvailable: true,
    };
    const withoutImage = {
      id: 'b-noimg', observationId: 'obs-noimg', capturedAt: new Date(6000).toISOString(),
      kind: 'browser' as const, url: 'https://example.com/detail', title: '详情页',
      image: { width: 1280, height: 720 },
    };
    const result = projectEvents([
      event(1, 'user_message', { text: '打开网页' }),
      event(2, 'task_started'),
      event(3, 'tool_execution_start', { tool: 'browser_observe', toolCallId: 'b-img', args: {} }),
      event(4, 'tool_execution_end', { tool: 'browser_observe', toolCallId: 'b-img', modelOutput: { text: 'ok', images: 1 }, observation: withImage }),
      event(5, 'tool_execution_start', { tool: 'browser_act', toolCallId: 'b-noimg', args: { commands: [{ command: 'eval', script: '1' }] } }),
      event(6, 'tool_execution_end', { tool: 'browser_act', toolCallId: 'b-noimg', modelOutput: { text: 'eval: ok', images: 0 }, observation: withoutImage }),
      event(7, 'task_completed'),
    ]);
    const reply = result.items[1].type === 'reply' ? result.items[1].reply : undefined;
    expect(reply?.environments?.[0].latestObservation?.id).toBe('b-img');
    expect(reply?.environments?.[0].title).toBe('详情页');
    expect(result.latestBrowserObservation?.id).toBe('b-img');
  });
});

it('关联用户附件与对应任务成功交付的文件，同时保留失败和成功的工具记录', () => {
  const file = { artifactId: 'f', name: '报告.md', bytes: 10, mimeType: 'text/markdown', isImage: false };
  const delivery = { ...file, artifactId: 'g', title: '完成的报告' };
  const events = [
    event(1, 'user_message', { attachments: [file] }),
    event(2, 'tool_execution_end', { toolCallId: '1', tool: 'artifact_deliver', result: delivery }),
    event(3, 'tool_execution_end', { taskId: 'task-2', toolCallId: '2', tool: 'artifact_deliver', isError: true, result: delivery }),
  ];
  const { items } = projectEvents(events);
  expect(items[0]).toMatchObject({ type: 'user', text: '', attachments: [file] });
  expect(items[1]).toMatchObject({ reply: { taskId: 'task-1', deliveredArtifacts: [delivery], segments: [{ tool: { status: 'done' } }] } });
  expect(items[2]).toMatchObject({ reply: { taskId: 'task-2', segments: [{ tool: { status: 'error' } }] } });
  expect(items[2].type === 'reply' && items[2].reply.deliveredArtifacts).toBeUndefined();
  expect(projectEvents([...events, event(4, 'history_rewound', { beforeSequence: 2 })]).items).toHaveLength(1);
});

it('[P1-4] 同批重复交付同一 artifactId 时（含 report_deliver_markdown 与 artifact_deliver）只投影一张交付卡', () => {
  const file = {
    artifactId: 'art-md-1',
    name: 'survey.md',
    bytes: 1024,
    mimeType: 'text/markdown',
    isImage: false,
    contentUrl: '/api/conversations/c1/artifacts/art-md-1/content',
  };
  const events: WorkspaceEvent[] = [
    event(1, 'user_message', { text: '汇总报告', taskId: 'task-dup' }),
    event(2, 'tool_execution_end', {
      taskId: 'task-dup',
      toolCallId: 'call-1',
      tool: 'report_deliver_markdown',
      isError: false,
      result: { artifact: file },
    }),
    event(3, 'tool_execution_end', {
      taskId: 'task-dup',
      toolCallId: 'call-2',
      tool: 'report_deliver_markdown',
      isError: false,
      result: { artifact: file, deduplicated: true },
    }),
    event(4, 'tool_execution_end', {
      taskId: 'task-dup',
      toolCallId: 'call-3',
      tool: 'artifact_deliver',
      isError: false,
      result: file,
    }),
  ];
  const { items } = projectEvents(events);
  const replyItem = items.find(item => item.type === 'reply');
  expect(replyItem?.type).toBe('reply');
  if (replyItem?.type === 'reply') {
    expect(replyItem.reply.deliveredArtifacts).toHaveLength(1);
    expect(replyItem.reply.deliveredArtifacts?.[0].artifactId).toBe('art-md-1');
  }
});

it('记忆工具具备中文标签与可读参数摘要', () => {
  expect(toolLabels.memory_read).toBe('读取记忆');
  expect(toolLabels.memory_grep).toBe('检索记忆');
  expect(toolLabels.memory_note).toBe('记录记忆');
  expect(describeArgs('memory_read', { target: 'wiki/profile/food.md' })).toBe('wiki/profile/food.md');
  expect(describeArgs('memory_read', { target: 'trace://subagent/t1/c1', offset: 10, limit: 40 })).toBe('trace://subagent/t1/c1 (10+40)');
  expect(describeArgs('memory_grep', { query: '香菜', scope: 'wiki' })).toBe('检索「香菜」 · 知识库');
  expect(describeArgs('memory_note', { mode: 'remember', content: '订票优先选靠窗座位' })).toBe('永久记住 · 「订票优先选靠窗座位」');
  expect(describeArgs('memory_note', { mode: 'candidate', content: '习惯用深色主题' })).toBe('候选记录 · 「习惯用深色主题」');
});
