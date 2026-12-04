import { describe, expect, it, vi, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ConversationView } from './ConversationView';
import { projectEvents, type Projection, type ReplyMessage, type TaskReply, type ToolCall } from './projection';
import type { WorkspaceEvent } from '../app/types';

const toolCall = (overrides: Partial<ToolCall> = {}): ToolCall => ({
  key: 't1:c1', callId: 'c1', tool: 'phone_tap', args: {}, result: undefined,
  summary: '点击截图 (10, 10)', initialSummary: '点击截图 (10, 10)', startedAt: '2026-11-18T00:00:00Z',
  status: 'done', taps: [],
  ...overrides,
});
const message = (key: string, text: string, archived: boolean, thinking?: string, streaming = false): ReplyMessage =>
  ({ key, text, thinking, timestamp: '2026-11-18T00:00:00Z', streaming, archived });
const reply = (state: TaskReply['state'], segments?: TaskReply['segments']): TaskReply => ({
  taskId: 't1', timestamp: '2026-11-18T00:00:00Z', state, toolCalls: 1, toolErrors: 0,
  segments: segments ?? [{ type: 'tool', tool: toolCall() }],
});
const projection = (state: TaskReply['state'], segments?: TaskReply['segments']): Projection => ({
  items: [{ type: 'reply', reply: reply(state, segments) }],
  observations: {}, screens: {}, taps: {}, webSources: new Map(), turns: 1, calls: 1, cache: 0, input: 0,
});
const noop = vi.fn();

afterEach(() => vi.unstubAllGlobals());

describe('执行过程自动展开与折叠', () => {
  it('运行中且为最新执行过程块时默认展开，任务结束后自动折叠', () => {
    const { rerender } = render(
      <ConversationView
        conversationId="c"
        projection={projection('running', [{ type: 'tool', tool: toolCall({ status: 'running' }) }])}
        editingEnabled={false}
        onEdit={noop}
        onOpenCall={noop}
      />,
    );
    expect(document.querySelector('.execution-process')).toHaveAttribute('open');

    rerender(
      <ConversationView
        conversationId="c"
        projection={projection('completed', [{ type: 'tool', tool: toolCall({ status: 'done' }) }])}
        editingEnabled={false}
        onEdit={noop}
        onOpenCall={noop}
      />,
    );
    expect(document.querySelector('.execution-process')).not.toHaveAttribute('open');
  });

  it('已取消任务默认折叠，用户手动点击后保持展开', () => {
    render(
      <ConversationView
        conversationId="c"
        projection={projection('cancelled')}
        editingEnabled={false}
        onEdit={noop}
        onOpenCall={noop}
      />,
    );
    const details = document.querySelector('.execution-process')!;
    expect(details).not.toHaveAttribute('open');

    fireEvent.click(details.querySelector('summary')!);
    expect(details).toHaveAttribute('open');
  });

  it('出现后续正文和新一轮执行过程块时，前一个执行过程块自动折叠，最新过程块保持展开', () => {
    const step1: TaskReply['segments'] = [
      { type: 'tool', tool: toolCall({ key: 't1:c1', callId: 'c1', status: 'running' }) },
    ];
    const { rerender } = render(
      <ConversationView
        conversationId="c"
        projection={projection('running', step1)}
        editingEnabled={false}
        onEdit={noop}
        onOpenCall={noop}
      />,
    );
    expect(document.querySelectorAll('.execution-process')).toHaveLength(1);
    expect(document.querySelectorAll('.execution-process')[0]).toHaveAttribute('open');

    const step2: TaskReply['segments'] = [
      { type: 'tool', tool: toolCall({ key: 't1:c1', callId: 'c1', status: 'done' }) },
      { type: 'message', message: message('m1', '第一步已完成，继续操作。', true) },
      { type: 'tool', tool: toolCall({ key: 't1:c2', callId: 'c2', tool: 'browser_observe', summary: '观察网页', status: 'running' }) },
    ];
    rerender(
      <ConversationView
        conversationId="c"
        projection={projection('running', step2)}
        editingEnabled={false}
        onEdit={noop}
        onOpenCall={noop}
      />,
    );

    const processes = document.querySelectorAll('.execution-process');
    expect(processes).toHaveLength(2);
    expect(processes[0]).not.toHaveAttribute('open');
    expect(processes[1]).toHaveAttribute('open');
  });
});

describe('按时间顺序交错渲染执行过程块与正文', () => {
  const segments: TaskReply['segments'] = [
    { type: 'message', message: message('m1', '先观察界面', true, '需要先看屏幕') },
    { type: 'tool', tool: toolCall() },
    { type: 'message', message: message('m2', '最终回答', false) },
  ];

  it('思考保留在执行过程块内，所有正文直接渲染在 execution-steps 外部且保持时间顺序', () => {
    render(
      <ConversationView
        conversationId="c"
        projection={projection('completed', segments)}
        editingEnabled={false}
        onEdit={noop}
        onOpenCall={noop}
      />,
    );

    const answers = document.querySelectorAll('.reply-answer .assistant-message');
    expect(answers).toHaveLength(2);
    expect(answers[0]).toHaveTextContent('先观察界面');
    expect(answers[1]).toHaveTextContent('最终回答');
    // 正文绝不出现在 execution-steps 内部
    for (const answer of answers) {
      expect(answer.closest('.execution-steps')).toBeNull();
    }

    const processes = document.querySelectorAll('.execution-process');
    expect(processes).toHaveLength(2);
    // 顺序：thinking 过程块 → 正文 1 → tool 过程块 → 正文 2
    expect(processes[0].compareDocumentPosition(answers[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(answers[0].compareDocumentPosition(processes[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(processes[1].compareDocumentPosition(answers[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const thought = processes[0].querySelector('.process-thought')!;
    expect(thought).not.toHaveAttribute('open');
    expect(thought.querySelector('.thought-preview')).toHaveTextContent('需要先看屏幕');
    expect(thought.querySelector('.orbit-mark')).not.toBeNull();
    expect(screen.getAllByText('需要先看屏幕')).toHaveLength(2);
  });

  it('无思考内容的消息直接渲染为正文，不生成多余的思考块', () => {
    render(
      <ConversationView
        conversationId="c"
        projection={projection('completed', [
          { type: 'message', message: message('m1', '纯文字', true) },
          { type: 'tool', tool: toolCall() },
        ])}
        editingEnabled={false}
        onEdit={noop}
        onOpenCall={noop}
      />,
    );
    expect(screen.getByText('纯文字')).toBeInTheDocument();
    expect(screen.queryByText('思考')).toBeNull();
    expect(document.querySelectorAll('.execution-process')).toHaveLength(1);
    const answer = document.querySelector('.reply-answer')!;
    const proc = document.querySelector('.execution-process')!;
    expect(answer.compareDocumentPosition(proc) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('回复指标：Output 与实时花费', () => {
  it('message-heading 显示 Input/Cache/Output 和花费，cost 按消息累加', () => {
    const withUsage = (key: string, cost: number): ReplyMessage => ({
      key, text: '回复', timestamp: '2026-11-18T00:00:00Z', streaming: false, archived: false,
      usage: { input: 100, cacheRead: 50, cacheWrite: 20, output: 30,
        cost: { input: 0.00001, output: 0.00002, cacheRead: 0.000005, cacheWrite: 0.000001, total: cost } },
    });
    render(<ConversationView conversationId="c" projection={projection('completed', [
      { type: 'message', message: withUsage('m-cost-1', 0.000035) },
      { type: 'message', message: withUsage('m-cost-2', 0.000015) },
    ])} editingEnabled={false} onEdit={noop} onOpenCall={noop} />);
    const metrics = document.querySelector('.reply-metrics')!;
    expect(metrics).toHaveTextContent('Input 340'); // 每条 100+50+20=170，两条合计
    expect(metrics).toHaveTextContent('Cache 100');
    expect(metrics).toHaveTextContent('Output 60');
    expect(metrics).toHaveTextContent('$0.000050'); // 两条消息 cost 累加
  });
});

describe('附件和交付文件', () => {
  const file = { artifactId: 'doc', name: '原件.md', title: '项目周报', summary: '本周进展', bytes: 42,
    mimeType: 'text/markdown', previewable: true, isImage: false };
  const renderFiles = (files: typeof file[], user = false) => {
    const data = projection('completed', []);
    if (user) data.items = [{ type: 'user', taskId: 't', key: 'u', text: '', timestamp: '', attachments: files }];
    else data.items = [{ type: 'reply', reply: { ...reply('completed', []), deliveredArtifacts: files } }];
    return render(<ConversationView conversationId="test" projection={data} editingEnabled onEdit={noop} onOpenCall={noop} />);
  };

  it('交付卡片含原名和下载，summary 仅在鼠标悬停时以浮层显示，文本预览转义标记并截断', async () => {
    const payload = '<script>unsafe()</script>' + 'x'.repeat(128 * 1024);
    const fetcher = vi.fn(async () => new Response(payload));
    vi.stubGlobal('fetch', fetcher);
    const { container } = renderFiles([file]);
    expect(screen.getByText('项目周报')).toBeVisible();
    expect(screen.queryByText('本周进展')).toBeNull();
    expect(screen.getByText(/原件.md · MD · 42 B/)).toBeVisible();
    const card = container.querySelector('.delivery-card')!;
    fireEvent.mouseEnter(card);
    expect(screen.getByRole('tooltip')).toHaveTextContent('本周进展');
    fireEvent.mouseLeave(card);
    expect(screen.queryByRole('tooltip')).toBeNull();
    const link = screen.getByRole('link', { name: '下载' });
    expect(link).toHaveAttribute('href', '/api/conversations/test/artifacts/doc/content');
    expect(link).toHaveAttribute('download', file.name);
    fireEvent.click(screen.getByRole('button', { name: '预览' }));
    const dialog = screen.getByRole('dialog', { name: file.name });
    expect(await screen.findByText(/仅显示前 128 KiB/)).toBeVisible();
    expect(fetcher).toHaveBeenCalledWith(link.getAttribute('href') + '?inline=1&maxBytes=131073', expect.objectContaining({ signal: expect.anything() }));
    expect(dialog.querySelector('pre')?.textContent).toBe(payload.slice(0, 128 * 1024));
    expect(dialog.querySelector('script, iframe')).toBeNull();
    fireEvent.click(screen.getByLabelText('关闭预览'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('用户消息的安全图片可放大，PDF 可在新标签预览', () => {
    renderFiles([{ ...file, name: '图片.png', mimeType: 'image/png', isImage: true },
      { ...file, artifactId: 'pdf', name: '资料.pdf', mimeType: 'application/pdf' }], true);
    fireEvent.click(screen.getByRole('button', { name: /^图片\.png/ }));
    expect(screen.getByRole('img', { name: '图片.png' })).toHaveAttribute('src', '/api/conversations/test/artifacts/doc/content?inline=1');
    fireEvent.click(screen.getByLabelText('关闭预览'));
    expect(screen.getByRole('link', { name: /资料.pdf/ })).toHaveAttribute('href', '/api/conversations/test/artifacts/pdf/content?inline=1');
  });

  it.each([true, false])('HTML/SVG 即便标为可预览也只提供下载 (用户附件 %s)', user => {
    const { container } = renderFiles([
      { ...file, name: '图.svg', mimeType: 'image/svg+xml', isImage: true },
      { ...file, artifactId: 'page', name: '页面.html', mimeType: 'text/html' },
    ], user);
    expect(container.querySelector('img, iframe, [href*="inline=1"]')).toBeNull();
    expect(screen.queryByRole('button', { name: '预览' })).toBeNull();
    expect(container.querySelectorAll('a[download]')).toHaveLength(2);
  });

  it('一条回复穿插多段浏览器工具与正文时，只渲染一个浏览器气泡且固定位于消息最底部', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 1, timestamp: '2026-12-03T00:00:00Z', event: 'user_message', taskId: 't1', text: '查询并下载' },
      { sequence: 2, timestamp: '2026-12-03T00:00:01Z', event: 'task_started', taskId: 't1' },
      { sequence: 3, timestamp: '2026-12-03T00:00:02Z', event: 'tool_execution_start', taskId: 't1', toolCallId: 'b1', tool: 'browser_observe', args: {} },
      { sequence: 4, timestamp: '2026-12-03T00:00:03Z', event: 'tool_execution_end', taskId: 't1', toolCallId: 'b1', tool: 'browser_observe',
        observation: { id: 'b1', observationId: 'o1', capturedAt: '2026-12-03T00:00:03Z', kind: 'browser', url: 'https://example.com/1', title: '页面1', screenshotAvailable: true } },
      { sequence: 5, timestamp: '2026-12-03T00:00:04Z', event: 'assistant_message', taskId: 't1', messageId: 'm1', text: '中间说明 1', stopReason: 'toolUse' },
      { sequence: 6, timestamp: '2026-12-03T00:00:05Z', event: 'tool_execution_start', taskId: 't1', toolCallId: 'b2', tool: 'browser_act', args: { commands: [{ command: 'navigate', url: 'https://example.com/2' }] } },
      { sequence: 7, timestamp: '2026-12-03T00:00:06Z', event: 'tool_execution_end', taskId: 't1', toolCallId: 'b2', tool: 'browser_act',
        observation: { id: 'b2', observationId: 'o2', capturedAt: '2026-12-03T00:00:06Z', kind: 'browser', url: 'https://example.com/2', title: '页面2', screenshotAvailable: true } },
      { sequence: 8, timestamp: '2026-12-03T00:00:07Z', event: 'assistant_message', taskId: 't1', messageId: 'm2', text: '最终答复', stopReason: 'stop' },
      { sequence: 9, timestamp: '2026-12-03T00:00:08Z', event: 'task_completed', taskId: 't1' },
    ];
    const { container } = render(
      <ConversationView conversationId="c1" projection={projectEvents(events)} editingEnabled={false}
        onEdit={() => {}} onOpenCall={() => {}} />,
    );
    const bubbles = container.querySelectorAll('.env-bubble-browser');
    expect(bubbles).toHaveLength(1);
    const content = container.querySelector('.assistant-content')!;
    expect(content.lastElementChild?.classList.contains('env-bubble-row')).toBe(true);
  });

  it('不渲染回答底部的 run-note，并在每条消息上方中央显示可点击切换日期的时间', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 1, timestamp: '2026-12-03T08:05:00Z', event: 'user_message', taskId: 't1', text: '你好' },
      { sequence: 2, timestamp: '2026-12-03T08:05:01Z', event: 'task_started', taskId: 't1' },
      { sequence: 3, timestamp: '2026-12-03T08:06:00Z', event: 'assistant_message', taskId: 't1', messageId: 'm1', text: '收到', stopReason: 'stop' },
      { sequence: 4, timestamp: '2026-12-03T08:06:01Z', event: 'task_completed', taskId: 't1', turns: 1, toolCalls: 0, toolErrors: 0, durationMs: 1000 },
    ];
    const { container } = render(
      <ConversationView conversationId="c1" projection={projectEvents(events)} editingEnabled={false}
        onEdit={() => {}} onOpenCall={() => {}} />,
    );
    expect(container.querySelector('.run-note')).toBeNull();
    expect(container.querySelector('.message-heading time')).toBeNull();
    const timeButtons = [...container.querySelectorAll<HTMLButtonElement>('.message-time-row .message-time')];
    expect(timeButtons).toHaveLength(2);
    const pad = (v: number) => String(v).padStart(2, '0');
    const uDate = new Date('2026-12-03T08:05:00Z');
    const hm = `${pad(uDate.getHours())}:${pad(uDate.getMinutes())}`;
    const full = `${uDate.getFullYear()}-${pad(uDate.getMonth() + 1)}-${pad(uDate.getDate())} ${hm}`;
    expect(timeButtons[0]).toHaveTextContent(hm);
    expect(timeButtons[0]).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(timeButtons[0]);
    expect(timeButtons[0]).toHaveTextContent(full);
    expect(timeButtons[0]).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(timeButtons[0]);
    expect(timeButtons[0]).toHaveTextContent(hm);
  });

  it('展示 task_create/task_status/task_cancel 工具调用与 subagent_report_wake 自动汇报唤醒标记', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 1, timestamp: '2026-12-04T09:00:00Z', event: 'user_message', taskId: 't1', text: '去后台查一下竞品' },
      { sequence: 2, timestamp: '2026-12-04T09:00:01Z', event: 'task_started', taskId: 't1' },
      { sequence: 3, timestamp: '2026-12-04T09:00:02Z', event: 'tool_execution_start', taskId: 't1', toolCallId: 'c1', tool: 'task_create', args: { title: '竞品调研', instruction: '收集竞品定价' } },
      { sequence: 4, timestamp: '2026-12-04T09:00:03Z', event: 'tool_execution_end', taskId: 't1', toolCallId: 'c1', tool: 'task_create', result: { task: { taskId: 'sub-1', title: '竞品调研' } } },
      { sequence: 5, timestamp: '2026-12-04T09:00:04Z', event: 'tool_execution_start', taskId: 't1', toolCallId: 'c2', tool: 'task_status', args: { taskId: 'sub-1' } },
      { sequence: 6, timestamp: '2026-12-04T09:00:05Z', event: 'tool_execution_end', taskId: 't1', toolCallId: 'c2', tool: 'task_status', result: { task: { taskId: 'sub-1', title: '竞品调研', status: 'running' } } },
      { sequence: 7, timestamp: '2026-12-04T09:00:06Z', event: 'tool_execution_start', taskId: 't1', toolCallId: 'c3', tool: 'task_cancel', args: { taskId: 'sub-2' } },
      { sequence: 8, timestamp: '2026-12-04T09:00:07Z', event: 'tool_execution_end', taskId: 't1', toolCallId: 'c3', tool: 'task_cancel', result: { outcome: 'cancelled' } },
      { sequence: 9, timestamp: '2026-12-04T09:00:08Z', event: 'assistant_message', taskId: 't1', messageId: 'm1', text: '已在后台启动。', stopReason: 'stop' },
      { sequence: 10, timestamp: '2026-12-04T09:00:09Z', event: 'task_completed', taskId: 't1', turns: 1, toolCalls: 3, toolErrors: 0, durationMs: 8000 },
      { sequence: 11, timestamp: '2026-12-04T09:02:00Z', event: 'task_started', taskId: 't2' },
      { sequence: 12, timestamp: '2026-12-04T09:02:01Z', event: 'harness_context', taskId: 't2', kind: 'subagent_report_wake', title: '后台任务自动汇报', summary: '竞品调研已完成' },
      { sequence: 13, timestamp: '2026-12-04T09:02:03Z', event: 'assistant_message', taskId: 't2', messageId: 'm2', text: '后台调研已完成，以下是核心结论。', stopReason: 'stop' },
      { sequence: 14, timestamp: '2026-12-04T09:02:04Z', event: 'task_completed', taskId: 't2', turns: 1, toolCalls: 0, toolErrors: 0, durationMs: 4000 },
    ];
    render(
      <ConversationView conversationId="c1" projection={projectEvents(events)} editingEnabled={false}
        onEdit={() => {}} onOpenCall={() => {}} />,
    );
    expect(screen.getByText('创建后台任务')).toBeInTheDocument();
    expect(screen.getByText('已创建「竞品调研」')).toBeInTheDocument();
    expect(screen.getByText('查看后台任务')).toBeInTheDocument();
    expect(screen.getByText('竞品调研 · running')).toBeInTheDocument();
    expect(screen.getByText('取消后台任务')).toBeInTheDocument();
    expect(screen.getByText('已取消')).toBeInTheDocument();
    expect(screen.getByText('后台任务自动汇报')).toBeInTheDocument();
    expect(screen.getByText('后台调研已完成，以下是核心结论。')).toBeInTheDocument();
  });
});
