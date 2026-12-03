import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TraceDock } from './TraceDock';
import { buildConversationTrace, buildTrace, type TraceEntry } from './trace';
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

  it('多轮时间线：每轮徽章与全部行的类型胶囊同时保留', () => {
    // 统一时间基准：首轮事件重映射到 2026，第二轮紧随其后（避免 fixture 的 1970 与 2026 混用）。
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const at = (sequence: number) => new Date(base + (sequence - 1) * 1000).toISOString();
    const multiEvents: WorkspaceEvent[] = [
      ...events.map(item => ({ ...item, timestamp: at(item.sequence) })),
      { sequence: 8, event: 'user_message', timestamp: at(8), taskId: 'task-2', text: '第二轮' },
      { sequence: 9, event: 'task_started', timestamp: at(9), taskId: 'task-2' },
      { sequence: 10, event: 'model_request', timestamp: at(10), taskId: 'task-2', id: 'req-2' },
      { sequence: 11, event: 'model_input_usage', timestamp: at(11), taskId: 'task-2', durationMs: 1000, usage: { input: 20 } },
      { sequence: 12, event: 'task_completed', timestamp: at(12), taskId: 'task-2', turns: 1, toolCalls: 0, toolErrors: 0, durationMs: 2000 },
    ] as WorkspaceEvent[];
    const projection = projectEvents(multiEvents);
    const multiModel = buildConversationTrace(multiEvents, projection.items);
    const last = projection.items.findLast(item => item.type === 'reply');
    const lastReply = last?.type === 'reply' ? last.reply : reply;
    render(<TraceDock conversationId="c" model={multiModel} reply={lastReply} open fullscreen={false}
      detail={undefined} height={320} labelWidth={220} onToggle={vi.fn()} onToggleFullscreen={vi.fn()}
      onOpenEntry={vi.fn()} onCloseDetail={vi.fn()} onHeight={vi.fn()} onLabelWidth={vi.fn()} onObservation={vi.fn()} />);
    expect([...document.querySelectorAll('.waterfall-group-header')].map(el => el.textContent))
      .toEqual(['第 1 轮', '第 2 轮']);
    // 两轮所有瀑布行都按序注入类型胶囊，没有因分组错位
    const rows = document.querySelectorAll('.trace-waterfall .waterfall-item');
    expect(rows).toHaveLength(multiModel.items.length);
    expect([...rows].map(row => row.querySelector('.trace-pill')?.textContent))
      .toEqual(multiModel.items.map(item => ({ user: '用户', model: '助手', tool: '工具', harness: 'Harness' })[multiModel.entries.get(item.id)!.kind]));
  });

  it('全屏点击行后高亮该行并同步切换，失败条目带错误标记', async () => {
    const user = userEvent.setup();
    const failEvents: WorkspaceEvent[] = [
      event(1, 'user_message', { text: '测试失败请求' }),
      event(2, 'task_started'),
      event(3, 'model_request', { id: 'req-err', model: 'gpt-6-luna' }),
      event(4, 'model_input_usage', { stopReason: 'error', durationMs: 783, usage: { input: 0, output: 0 } }),
      event(5, 'assistant_message', { stopReason: 'error', errorMessage: 'Request timed out.', text: '' }),
      event(6, 'tool_execution_start', { tool: 'artifact_save', toolCallId: 'call-err', args: {} }),
      event(7, 'tool_execution_end', { tool: 'artifact_save', toolCallId: 'call-err', isError: true, result: null }),
      event(8, 'task_completed', { turns: 1, toolCalls: 1, toolErrors: 1, durationMs: 5000 }),
    ];
    const failProjection = projectEvents(failEvents);
    const failReply = failProjection.items.findLast(item => item.type === 'reply')!;
    if (failReply.type !== 'reply') throw new Error('no reply');
    const failModel = buildTrace(failEvents, failReply.reply, new Date(1000).toISOString());

    function FullscreenHost() {
      const [detail, setDetail] = useState<TraceEntry>();
      return <TraceDock conversationId="c" model={failModel} reply={failReply.reply} open fullscreen
        detail={detail} height={320} labelWidth={220} onToggle={vi.fn()} onToggleFullscreen={vi.fn()}
        onOpenEntry={setDetail} onCloseDetail={() => setDetail(undefined)}
        onHeight={vi.fn()} onLabelWidth={vi.fn()} onObservation={vi.fn()} />;
    }
    render(<FullscreenHost />);
    const rows = [...document.querySelectorAll<HTMLElement>('.trace-waterfall .waterfall-row')];
    expect(rows).toHaveLength(3);
    // 失败的模型请求行与报错的工具行均带 data-error="true"
    expect(rows[0].dataset.error).toBeUndefined();
    expect(rows[1].dataset.error).toBe('true');
    expect(rows[2].dataset.error).toBe('true');
    // 初始无选中行
    expect(rows.some(r => r.dataset.selected === 'true')).toBe(false);
    // 点击第 2 行（失败的模型请求）的标签
    await user.click(rows[1].querySelector('.waterfall-item-label')!);
    expect(rows[1].dataset.selected).toBe('true');
    expect(rows[1]).toHaveAttribute('aria-current', 'true');
    expect(rows[2].dataset.selected).toBeUndefined();
    // 切换到第 3 行（artifact_save）
    await user.click(rows[2].querySelector('.waterfall-item-label')!);
    expect(rows[1].dataset.selected).toBeUndefined();
    expect(rows[2].dataset.selected).toBe('true');
    expect(rows[2]).toHaveAttribute('aria-current', 'true');
  });
});
