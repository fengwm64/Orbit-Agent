import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ConversationView } from './ConversationView';
import type { Projection, ReplyMessage, TaskReply, ToolCall } from './projection';

const toolCall = (): ToolCall => ({
  key: 't1:c1', callId: 'c1', tool: 'phone_tap', args: {}, result: undefined,
  summary: '点击截图 (10, 10)', initialSummary: '点击截图 (10, 10)', startedAt: '2026-11-18T00:00:00Z',
  status: 'done', taps: [],
});
const message = (key: string, text: string, archived: boolean, thinking?: string): ReplyMessage =>
  ({ key, text, thinking, timestamp: '2026-11-18T00:00:00Z', streaming: false, archived });
const reply = (state: TaskReply['state'], segments?: TaskReply['segments']): TaskReply => ({
  taskId: 't1', timestamp: '2026-11-18T00:00:00Z', state, toolCalls: 1, toolErrors: 0,
  segments: segments ?? [{ type: 'tool', tool: toolCall() }],
});
const projection = (state: TaskReply['state'], segments?: TaskReply['segments']): Projection => ({
  items: [{ type: 'reply', reply: reply(state, segments) }],
  observations: {}, screens: {}, taps: {}, webSources: new Map(), turns: 1, calls: 1, cache: 0, input: 0,
});
const noop = vi.fn();
const stubMatchMedia = (mobile: boolean) => vi.stubGlobal('matchMedia', (query: string) => ({
  matches: mobile && query.includes('max-width: 759px'), media: query,
  addEventListener() {}, removeEventListener() {}, onchange: null, dispatchEvent: () => false,
}));

afterEach(() => vi.unstubAllGlobals());

describe('执行过程默认展开/折叠', () => {
  it('桌面：已取消任务默认展开', () => {
    stubMatchMedia(false);
    render(<ConversationView conversationId="c" projection={projection('cancelled')} editingEnabled={false} onPrompt={noop} onEdit={noop} onOpenCall={noop} />);
    expect(document.querySelector('.execution-process')).toHaveAttribute('open');
  });

  it('移动端：已取消任务默认折叠', () => {
    stubMatchMedia(true);
    render(<ConversationView conversationId="c" projection={projection('cancelled')} editingEnabled={false} onPrompt={noop} onEdit={noop} onOpenCall={noop} />);
    expect(document.querySelector('.execution-process')).not.toHaveAttribute('open');
  });

  it('移动端：运行中任务仍默认展开', () => {
    stubMatchMedia(true);
    render(<ConversationView conversationId="c" projection={projection('running')} editingEnabled={false} onPrompt={noop} onEdit={noop} onOpenCall={noop} />);
    expect(document.querySelector('.execution-process')).toHaveAttribute('open');
  });
});

describe('执行流与回答区的消息分工', () => {
  const segments: TaskReply['segments'] = [
    { type: 'message', message: message('m1', '先观察界面', true, '需要先看屏幕') },
    { type: 'tool', tool: toolCall() },
    { type: 'message', message: message('m2', '最终回答', false) },
  ];

  it('已归档消息按事件顺序渲染进执行流，含思考折叠块', () => {
    stubMatchMedia(false);
    render(<ConversationView conversationId="c" projection={projection('completed', segments)} editingEnabled={false} onPrompt={noop} onEdit={noop} onOpenCall={noop} />);
    const steps = document.querySelector('.execution-steps-inner')!;
    const row = document.querySelector('.tool-row')!;
    const process = document.querySelector('.process-message')!;
    // 顺序：归档消息在工具行之前
    expect(steps.compareDocumentPosition(process) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(steps.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(process.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('先观察界面')).toBeInTheDocument();
    expect(screen.getByText('思考')).toBeInTheDocument();
    // 思考默认折叠：预览与全文同时在 DOM，预览在 summary 行内、全文在展开区。
    const thought = document.querySelector('.process-thought')!;
    expect(thought).not.toHaveAttribute('open');
    expect(thought.querySelector('.thought-preview')).toHaveTextContent('需要先看屏幕');
    expect(thought.querySelector('.orbit-mark')).not.toBeNull();
    expect(screen.getAllByText('需要先看屏幕')).toHaveLength(2);
  });

  it('未归档的最终回答只出现在回答区，不在执行流重复', () => {
    stubMatchMedia(false);
    render(<ConversationView conversationId="c" projection={projection('completed', segments)} editingEnabled={false} onPrompt={noop} onEdit={noop} onOpenCall={noop} />);
    const answers = document.querySelectorAll('.reply-answer .assistant-message');
    expect(answers).toHaveLength(1);
    expect(answers[0]).toHaveTextContent('最终回答');
    expect(document.querySelectorAll('.process-message')).toHaveLength(1);
  });

  it('无思考内容的归档消息只渲染正文，不出现思考块', () => {
    stubMatchMedia(false);
    render(<ConversationView conversationId="c" projection={projection('completed', [
      { type: 'message', message: message('m1', '纯文字', true) },
      { type: 'tool', tool: toolCall() },
    ])} editingEnabled={false} onPrompt={noop} onEdit={noop} onOpenCall={noop} />);
    expect(screen.getByText('纯文字')).toBeInTheDocument();
    expect(screen.queryByText('思考')).toBeNull();
    // 回答正文只带图标（无「回答」文案），图标左缘与思考行对齐。
    const body = document.querySelector('.process-body')!;
    expect(body.querySelector('.process-body-icon')).not.toBeNull();
    expect(body.querySelector('.process-body-label')).toBeNull();
    expect(body.querySelector('.thought-sep')).toBeNull();
    expect(body.querySelector('.process-answer')).toHaveTextContent('纯文字');
  });
});

describe('回复指标：Output 与实时花费', () => {
  it('message-heading 显示 Input/Cache/Output 和花费，cost 按消息累加', () => {
    stubMatchMedia(false);
    const withUsage = (cost: number): ReplyMessage => ({
      key: 'm-cost', text: '回复', timestamp: '2026-11-18T00:00:00Z', streaming: false, archived: false,
      usage: { input: 100, cacheRead: 50, cacheWrite: 20, output: 30,
        cost: { input: 0.00001, output: 0.00002, cacheRead: 0.000005, cacheWrite: 0.000001, total: cost } },
    });
    render(<ConversationView conversationId="c" projection={projection('completed', [
      { type: 'message', message: withUsage(0.000035) },
      { type: 'message', message: withUsage(0.000015) },
    ])} editingEnabled={false} onPrompt={noop} onEdit={noop} onOpenCall={noop} />);
    const metrics = document.querySelector('.reply-metrics')!;
    expect(metrics).toHaveTextContent('Input 340'); // 每条 100+50+20=170，两条合计
    expect(metrics).toHaveTextContent('Cache 100');
    expect(metrics).toHaveTextContent('Output 60');
    expect(metrics).toHaveTextContent('$0.000050'); // 两条消息 cost 累加
  });
});
