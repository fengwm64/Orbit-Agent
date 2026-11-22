import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TraceSidebar } from './TraceSidebar';
import { buildTrace } from './trace';
import { projectEvents } from './projection';
import type { WorkspaceEvent } from '../app/types';

const event = (sequence: number, name: string, fields: Record<string, unknown> = {}): WorkspaceEvent => ({
  sequence, event: name, timestamp: new Date(sequence * 1000).toISOString(), taskId: 'task-1', ...fields,
});

const events: WorkspaceEvent[] = [
  event(1, 'user_message', { text: '观察手机并整理关键信息' }),
  event(2, 'task_started'),
  event(3, 'model_request', { id: 'req-1', model: 'gpt-6-luna' }),
  event(4, 'assistant_message', { text: '已完成观察', thinking: '用户要观察手机并整理关键信息，先看当前屏幕。',
    content: [
      { type: 'thinking', thinking: '用户要观察手机并整理关键信息，先看当前屏幕。', thinkingSignature: 'sig-think' },
      { type: 'text', text: '已完成观察' },
      { type: 'toolCall', id: 'call-1', name: 'phone_observe', arguments: { hint: '全屏' } },
    ],
    stopReason: 'stop', durationMs: 4000, usage: { input: 100, cacheRead: 50, cacheWrite: 0, output: 20 } }),
  event(5, 'model_input_usage', { stopReason: 'toolUse', durationMs: 4000, usage: { input: 100, cacheRead: 50, cacheWrite: 0, output: 20, reasoning: 12, totalInput: 150, totalTokens: 170 } }),
  event(6, 'tool_execution_start', { tool: 'phone_observe', toolCallId: 'call-1', args: { hint: '全屏' } }),
  event(7, 'tool_execution_end', { tool: 'phone_observe', toolCallId: 'call-1', durationMs: 800, result: { kind: 'phone_observation' } }),
  event(8, 'task_completed', { turns: 1, toolCalls: 1, toolErrors: 0, durationMs: 6000 }),
];
const projection = projectEvents(events);
const lastItem = projection.items.findLast(item => item.type === 'reply');
const reply = lastItem?.type === 'reply' ? lastItem.reply : undefined!;
const model = buildTrace(events, reply, '2026-01-01T00:00:00.000Z');

const noop = vi.fn();

describe('TraceSidebar 调用详情侧边栏', () => {
  it('工具条目：概述/参数/结果/计时标签页，参数与结果可切换', async () => {
    const user = userEvent.setup();
    render(<TraceSidebar conversationId="c" entry={model.entries.get('task-1:call-1')!}
      onClose={noop} onObservation={noop} />);
    const sidebar = document.querySelector('.trace-sidebar')!;
    expect(sidebar).toHaveTextContent('观察手机界面');
    expect(sidebar).toHaveTextContent('概述');
    await user.click(screen.getByRole('tab', { name: '参数' }));
    expect(sidebar).toHaveTextContent('全屏');
    await user.click(screen.getByRole('tab', { name: '结果' }));
    expect(sidebar).toHaveTextContent('phone_observation');
  });

  it('模型条目：概述含 Token 与请求查看器链接，正文展示助手回复', async () => {
    const user = userEvent.setup();
    render(<TraceSidebar conversationId="c" entry={model.entries.get('model-5')!}
      onClose={noop} onObservation={noop} />);
    const sidebar = document.querySelector('.trace-sidebar')!;
    expect(sidebar).toHaveTextContent('模型请求 #1');
    expect(sidebar).toHaveTextContent('170 tok');
    expect(sidebar).toHaveTextContent('请求计时');
    expect(sidebar).toHaveTextContent('首 token 延迟');
    expect(sidebar).toHaveTextContent('Prefill 速度');
    expect(sidebar).toHaveTextContent('生成速度');
    expect(screen.getByRole('link', { name: /原始请求/ })).toHaveAttribute('href', '/context.html?conversation=c');
    expect(sidebar).toHaveTextContent('思考');
    expect(sidebar).toHaveTextContent('用户要观察手机并整理关键信息');
    expect(sidebar).toHaveTextContent('phone_observe'); // 预览块的工具调用行
    expect(sidebar).not.toHaveTextContent('完整输出');
    await user.click(screen.getByRole('tab', { name: '预览' }));
    expect(sidebar).toHaveTextContent('已完成观察');
  });

  it('预览标签页：工具调用显示为链接行，点击跳转到对应工具条目', async () => {
    const user = userEvent.setup();
    const onJump = vi.fn();
    render(<TraceSidebar conversationId="c" entry={model.entries.get('model-5')!}
      toolEntries={[...model.entries.values()]} onJumpToEntry={onJump}
      onClose={noop} onObservation={noop} />);
    await user.click(screen.getByRole('tab', { name: '预览' }));
    const tool = screen.getByTitle('跳转到时间线中的工具调用');
    expect(tool).toHaveTextContent('phone_observe');
    expect(tool).toHaveTextContent('hint');
    // 顺序：text 正文在 toolCall 之前（content 块真实顺序 thinking→text→toolCall）
    const prose = document.querySelector('.trace-preview')!;
    expect(prose.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(tool);
    expect(onJump).toHaveBeenCalledTimes(1);
  });

  it('原始内容标签页：按块展示 thinking/text/toolCall 的原始载荷', async () => {
    const user = userEvent.setup();
    render(<TraceSidebar conversationId="c" entry={model.entries.get('model-5')!}
      onClose={noop} onObservation={noop} />);
    await user.click(screen.getByRole('tab', { name: '原始内容' }));
    const sidebar = document.querySelector('.trace-sidebar')!;
    expect(sidebar).toHaveTextContent('块 #1 thinking');
    expect(sidebar).toHaveTextContent('块 #2 text');
    expect(sidebar).toHaveTextContent('块 #3 toolCall');
    expect(sidebar).toHaveTextContent('用户要观察手机并整理关键信息'); // thinking 原文
    expect(sidebar).toHaveTextContent('phone_observe'); // toolCall 原始 JSON
  });

  it('用量标签页：本次请求与会话累计分块，命中率/回答/比例条按口径计算', async () => {
    const user = userEvent.setup();
    render(<TraceSidebar conversationId="c" entry={model.entries.get('model-5')!}
      onClose={noop} onObservation={noop} />);
    await user.click(screen.getByRole('tab', { name: '用量' }));
    const sidebar = document.querySelector('.trace-sidebar')!;
    expect(sidebar).toHaveTextContent('本次请求用量');
    expect(sidebar).toHaveTextContent('会话累计');
    expect(sidebar).toHaveTextContent('共 170 tokens');
    expect(sidebar).toHaveTextContent('33.3%'); // 缓存命中 50 / 输入 150
    expect(sidebar).toHaveTextContent('推理');
    expect(sidebar).toHaveTextContent('回答');
    // 回答 = 输出 20 − 推理 12 = 8；千分位格式
    expect(sidebar.textContent).toContain('8');
    expect(sidebar.querySelectorAll('.trace-bar-seg.hit').length).toBeGreaterThan(0);
  });

  it('用量项 ⓘ 点击后展示口径提示，再点收起', async () => {
    const user = userEvent.setup();
    render(<TraceSidebar conversationId="c" entry={model.entries.get('model-5')!}
      onClose={noop} onObservation={noop} />);
    await user.click(screen.getByRole('tab', { name: '用量' }));
    const info = screen.getAllByRole('button', { name: '缓存命中口径说明' })[0];
    expect(document.querySelector('.trace-tip')).toBeNull();
    await user.click(info);
    expect(screen.getAllByRole('tooltip')[0]).toHaveTextContent('从缓存读取的输入');
    await user.click(info);
    expect(document.querySelector('.trace-tip')).toBeNull();
  });

  it('点击「请求用量」小标题跳到用量标签页', async () => {
    const user = userEvent.setup();
    render(<TraceSidebar conversationId="c" entry={model.entries.get('model-5')!}
      onClose={noop} onObservation={noop} />);
    await user.click(screen.getByRole('button', { name: /请求用量/ }));
    expect(screen.getByRole('tab', { name: '用量' })).toHaveAttribute('aria-selected', 'true');
    expect(document.querySelector('.trace-sidebar')!).toHaveTextContent('本次请求用量');
  });

  it('点击「请求计时」小标题跳到计时标签页，含本次请求计时与会话计时分位数', async () => {
    const user = userEvent.setup();
    render(<TraceSidebar conversationId="c" entry={model.entries.get('model-5')!}
      onClose={noop} onObservation={noop} />);
    await user.click(screen.getByRole('button', { name: /请求计时/ }));
    expect(screen.getByRole('tab', { name: '计时' })).toHaveAttribute('aria-selected', 'true');
    const sidebar = document.querySelector('.trace-sidebar')!;
    expect(sidebar).toHaveTextContent('本次请求计时');
    expect(sidebar).toHaveTextContent('总时长');
    expect(sidebar).toHaveTextContent('会话计时');
    expect(sidebar).toHaveTextContent('首 token 延迟 P50');
    expect(sidebar).toHaveTextContent('首 token 延迟 P95');
    expect(sidebar).toHaveTextContent('首 token 延迟 P99');
    expect(sidebar).toHaveTextContent('Prefill 速度 P50');
    expect(sidebar).toHaveTextContent('Prefill 速度 P95');
    expect(sidebar).toHaveTextContent('Prefill 速度 P99');
    expect(sidebar).toHaveTextContent('生成速度 P50');
    expect(sidebar).toHaveTextContent('生成速度 P95');
    expect(sidebar).toHaveTextContent('生成速度 P99');
    expect(sidebar).not.toHaveTextContent('Token 用量');
  });

  it('用户消息条目：单标签页展示内容', () => {
    render(<TraceSidebar conversationId="c" entry={model.entries.get('user-1')!} onClose={noop} onObservation={noop} />);
    expect(document.querySelector('.trace-sidebar')!).toHaveTextContent('观察手机并整理关键信息');
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('未选中条目：空态占位且无关闭按钮', () => {
    render(<TraceSidebar conversationId="c" onClose={noop} onObservation={noop} />);
    const sidebar = document.querySelector('.trace-sidebar')!;
    expect(sidebar).toHaveTextContent('点击时间线上的条目');
    expect(screen.queryByRole('button', { name: '关闭详情' })).toBeNull();
  });

  it('关闭按钮触发 onClose', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<TraceSidebar conversationId="c" entry={model.entries.get('task-1:call-1')!} onClose={onClose} onObservation={noop} />);
    await user.click(screen.getByRole('button', { name: '关闭详情' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
