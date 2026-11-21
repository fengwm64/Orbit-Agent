import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TraceDock } from './TraceDock';
import { buildTrace, type TraceEntry } from './trace';
import { projectEvents, type TaskReply } from './projection';
import type { WorkspaceEvent } from '../app/types';

const event = (sequence: number, name: string, fields: Record<string, unknown> = {}): WorkspaceEvent => ({
  sequence, event: name, timestamp: new Date(sequence * 1000).toISOString(), taskId: 'task-1', ...fields,
});

const events: WorkspaceEvent[] = [
  event(1, 'user_message', { text: '观察手机并整理关键信息' }),
  event(2, 'task_started'),
  event(3, 'model_request', { id: 'req-1', model: 'gpt-6-luna' }),
  event(4, 'model_input_usage', { stopReason: 'toolUse', durationMs: 4000, usage: { input: 100, cacheRead: 50, cacheWrite: 0, output: 20 } }),
  event(5, 'tool_execution_start', { tool: 'phone_observe', toolCallId: 'call-1', args: { hint: '全屏' } }),
  event(6, 'tool_execution_end', { tool: 'phone_observe', toolCallId: 'call-1', durationMs: 800, result: { kind: 'phone_observation' } }),
  event(7, 'task_completed', { turns: 1, toolCalls: 1, toolErrors: 0, durationMs: 6000 }),
];
const projection = projectEvents(events);
const lastItem = projection.items.findLast(item => item.type === 'reply');
const reply: TaskReply = lastItem?.type === 'reply' ? lastItem.reply : undefined as unknown as TaskReply;
const model = buildTrace(events, reply, '2026-01-01T00:00:00.000Z');

interface TraceState { open: boolean; fullscreen: boolean; detail?: TraceEntry; height: number; labelWidth: number }
function Host({ onOpenEntry }: { onOpenEntry?: (entry: TraceEntry) => void } = {}) {
  const [trace, setTrace] = useState<TraceState>({ open: false, fullscreen: false, height: 320, labelWidth: 220 });
  return <TraceDock conversationId="c" model={model} reply={reply} open={trace.open} fullscreen={trace.fullscreen}
    detail={trace.detail} height={trace.height} labelWidth={trace.labelWidth}
    onToggle={() => setTrace(value => value.fullscreen
      ? { ...value, fullscreen: false, open: false, detail: undefined }
      : { ...value, open: !value.open })}
    onToggleFullscreen={() => setTrace(value => ({ ...value, fullscreen: !value.fullscreen, open: true }))}
    onOpenEntry={entry => { onOpenEntry?.(entry); setTrace(value => ({ ...value, open: true, detail: entry })); }}
    onCloseDetail={() => setTrace(value => ({ ...value, detail: undefined }))}
    onHeight={height => setTrace(value => ({ ...value, height }))}
    onLabelWidth={width => setTrace(value => ({ ...value, labelWidth: width }))}
    onObservation={vi.fn()} />;
}

describe('TraceDock 底部诊断栏', () => {
  it('收起态：摘要条显示状态、耗时与计数，mini 瀑布存在', () => {
    render(<Host />);
    const bar = document.querySelector('.trace-dock-bar')!;
    expect(bar).toHaveAttribute('aria-expanded', 'false');
    expect(bar).toHaveTextContent('已完成');
    expect(bar).toHaveTextContent('1 次请求 · 1 次工具');
    const mini = document.querySelector('.trace-mini')!;
    expect(mini).not.toBeNull();
    expect([...mini.querySelectorAll('.trace-mini-label')].map(el => el.textContent)).toEqual(['输入', '模型', '工具']);
    // 全屏按钮在 mini 右侧
    const fullscreen = document.querySelector('.trace-fullscreen')!;
    expect(mini.compareDocumentPosition(fullscreen) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('展开瀑布：行标签带类型胶囊与真实内容，dock 内无侧边栏', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(document.querySelector('.trace-dock-bar')!);
    expect(screen.getByText('模型请求 #1')).toBeInTheDocument();
    const pills = document.querySelectorAll('.trace-waterfall .trace-pill');
    expect(pills.length).toBe(3); // 用户 + 助手 + 工具（无循环调用，无 Harness 行）
    expect(document.querySelector('.trace-pill.user')).not.toBeNull();
    expect(document.querySelector('.trace-pill.model')).not.toBeNull();
    expect(document.querySelector('.trace-sidebar')).toBeNull();
  });

  it('非全屏点击条目：详细页滑入展示该次调用，可关闭', async () => {
    const user = userEvent.setup();
    const onOpenEntry = vi.fn();
    render(<Host onOpenEntry={onOpenEntry} />);
    await user.click(document.querySelector('.trace-dock-bar')!);
    await user.click(document.querySelector('.trace-waterfall .waterfall-item-bar')!);
    expect(onOpenEntry).toHaveBeenCalledTimes(1);
    expect(onOpenEntry.mock.calls[0][0]).toMatchObject({ kind: 'tool', card: { callId: 'call-1' } });
    expect(document.querySelector('.trace-dock.fullscreen')).toBeNull();
    const page = document.querySelector('.trace-detail')!;
    expect(page).toHaveTextContent('观察手机界面');
    await user.click(screen.getByRole('button', { name: '关闭详情' }));
    expect(document.querySelector('.trace-detail')).toBeNull();
  });

  it('全屏切换：dock 占满面板，再次点击退出', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(screen.getByRole('button', { name: '全屏执行时间线' }));
    expect(document.querySelector('.trace-dock.fullscreen')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: '退出全屏' }));
    expect(document.querySelector('.trace-dock.fullscreen')).toBeNull();
  });

  it('纵向拉伸手柄仅在展开且非全屏时存在', async () => {
    const user = userEvent.setup();
    render(<Host />);
    // 收起态：无拉伸手柄
    expect(document.querySelector('.trace-resize')).toBeNull();
    expect(document.querySelector('.trace-body-wrap')).not.toBeNull();
    // 展开态（非全屏）：恰好一个纵向拉伸手柄
    await user.click(document.querySelector('.trace-dock-bar')!);
    expect(document.querySelectorAll('.trace-resize')).toHaveLength(1);
    // 全屏态：无拉伸手柄
    await user.click(screen.getByRole('button', { name: '全屏执行时间线' }));
    expect(document.querySelector('.trace-resize')).toBeNull();
  });
});
