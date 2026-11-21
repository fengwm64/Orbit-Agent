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
  event(4, 'assistant_message', { text: '已完成观察', stopReason: 'stop', durationMs: 4000, usage: { input: 100, cacheRead: 50, cacheWrite: 0, output: 20 } }),
  event(5, 'model_input_usage', { stopReason: 'toolUse', durationMs: 4000, usage: { input: 100, cacheRead: 50, cacheWrite: 0, output: 20 } }),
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
    expect(sidebar).toHaveTextContent('新增输入 100');
    expect(screen.getByRole('link', { name: /打开请求查看器/ })).toHaveAttribute('href', '/context.html?conversation=c');
    await user.click(screen.getByRole('tab', { name: '正文' }));
    expect(sidebar).toHaveTextContent('已完成观察');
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
