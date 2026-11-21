import { describe, expect, it } from 'vitest';
import { buildTrace } from './trace';
import { projectEvents } from './projection';
import type { TaskReply, ToolCall } from './projection';
import type { WorkspaceEvent } from '../app/types';

const event = (sequence: number, name: string, fields: Record<string, unknown> = {}, taskId = 'task-1'): WorkspaceEvent => ({
  sequence, event: name, timestamp: new Date(sequence * 1000).toISOString(), taskId, ...fields,
});
const card = (over: Partial<ToolCall> = {}): ToolCall => ({
  key: 'task-1:call-1', callId: 'call-1', tool: 'phone_observe', args: {}, result: undefined,
  summary: '', initialSummary: '', startedAt: '2026-01-01T00:00:04.000Z', status: 'done', durationMs: 800, taps: [], ...over,
});
const reply = (over: Partial<TaskReply> = {}): TaskReply => ({
  taskId: 'task-1', timestamp: '2026-01-01T00:00:02.000Z', state: 'completed',
  segments: [{ type: 'tool', tool: card() }], toolCalls: 1, toolErrors: 0, durationMs: 6000, ...over,
});

describe('buildTrace', () => {
  it('模型请求顺序配对并生成详情索引', () => {
    const model = buildTrace([
      event(3, 'model_request', { id: 'req-1' }),
      event(4, 'model_input_usage', { stopReason: 'toolUse', durationMs: 4000, usage: { input: 100, cacheRead: 50, output: 20 } }),
      event(6, 'model_request', { id: 'req-2' }),
      event(7, 'model_input_usage', { stopReason: 'stop', durationMs: 2000, usage: { input: 10, cacheRead: 140, output: 90 } }),
    ], reply());
    expect(model.counts.requests).toBe(2);
    expect(model.items.filter(item => item.id.startsWith('model-')).map(item => item.name)).toEqual(['模型请求 #1', '模型请求 #2']);
    const first = model.entries.get('model-4');
    expect(first?.model).toMatchObject({ requestId: 'req-1', no: 1, durationMs: 4000, stopReason: 'toolUse' });
    // items 按时间序排列：模型请求（+2s）先于工具（+4s 开始于 usage 关闭后）……实际排序只看 startTime
    const starts = model.items.map(item => item.startTime ?? 0);
    expect([...starts].sort((a, b) => a - b)).toEqual(starts);
  });

  it('工具 span 来自投影卡片；running 无 endTime 且不加结束 marker', () => {
    const model = buildTrace([], reply({
      state: 'running', durationMs: undefined,
      segments: [{ type: 'tool', tool: card({ status: 'running', durationMs: undefined }) }],
    }));
    expect(model.items).toHaveLength(1);
    expect(model.items[0].endTime).toBeUndefined();
    expect(model.markers.find(marker => marker.id === 'end')).toBeUndefined();
    expect(model.totalMs).toBeGreaterThanOrEqual(1000);
  });

  it('已完成任务在 durationMs 处加结束 marker', () => {
    const model = buildTrace([], reply());
    expect(model.markers).toHaveLength(1);
    expect(model.markers[0]).toMatchObject({ id: 'end', time: 6000 });
  });

  it('用户消息生成用户瞬时行，标签显示真实内容', () => {
    const events: WorkspaceEvent[] = [
      event(1, 'user_message', { text: '帮我在高德地图上搜索番禺校区' }),
      event(3, 'model_request', { id: 'req-1' }),
      event(4, 'model_input_usage', { stopReason: 'stop', durationMs: 3000, usage: { input: 5 } }),
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    expect(model.entries.get('user-1')).toMatchObject({ kind: 'user', text: '帮我在高德地图上搜索番禺校区' });
    expect(model.items.find(item => item.id === 'user-1')?.name).toBe('帮我在高德地图上搜索番禺校区');
    expect(model.items.find(item => item.id === 'model-4')?.name).toBe('模型请求 #1'); // 无 assistant_message 时回退编号
  });

  it('tool_loop_warning 事件生成 Harness 行并携带后端消息', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 1, event: 'user_message', taskId: 'task-1', timestamp: '2026-01-01T00:00:00.000Z', text: '反复点击' },
      { sequence: 9, event: 'tool_loop_warning', taskId: 'task-1', timestamp: '2026-01-01T00:00:12.000Z',
        tool: 'phone_tap', consecutiveCalls: 3, message: '可能陷入循环：连续调用相同工具且执行参数相同。' },
      { sequence: 15, event: 'tool_loop_warning', taskId: 'task-1', timestamp: '2026-01-01T00:00:20.000Z',
        tool: 'phone_tap', consecutiveCalls: 4, message: '可能陷入循环：连续调用相同工具且执行参数相同。' },
      { sequence: 16, event: 'tool_loop_warning', taskId: 'task-0', timestamp: '2026-01-01T00:00:21.000Z',
        tool: 'phone_tap', consecutiveCalls: 9, message: '其他任务' },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    const harness = model.items.filter(item => item.id.startsWith('harness-loop-'));
    expect(harness.map(item => item.name)).toEqual(['循环调用警告 · phone_tap ×3', '循环调用警告 · phone_tap ×4']);
    expect(model.entries.get('harness-loop-9')).toMatchObject({
      kind: 'harness', label: '循环调用警告', offset: 12000,
      note: '可能陷入循环：连续调用相同工具且执行参数相同。',
    });
    expect(model.items.find(item => item.id === 'harness-loop-15')?.startTime).toBe(20000);
  });

  it('助手正文配对到模型条目并成为行标签', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 3, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.000Z', id: 'req-1' },
      { sequence: 4, event: 'assistant_message', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.000Z',
        text: '已找到番禺校区地铁路线', stopReason: 'stop', durationMs: 3000, usage: { input: 5 } },
      { sequence: 5, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.000Z',
        stopReason: 'stop', durationMs: 3000, usage: { input: 5 } },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    expect(model.entries.get('model-5')?.model?.text).toBe('已找到番禺校区地铁路线');
    expect(model.items.find(item => item.id === 'model-5')?.name).toBe('已找到番禺校区地铁路线');
  });

  it('0ms 工具有明确 endTime（零宽 sliver），不产生渐隐长条', () => {
    const model = buildTrace([], reply({ segments: [{ type: 'tool', tool: card({
      key: 'task-1:call-3', callId: 'call-3', tool: 'task_state', durationMs: 0,
    }) }] }));
    const item = model.items.find(entry => entry.id === 'task-1:call-3')!;
    expect(item.endTime).toBe(item.startTime);
  });

  it('工具行标签展示工具名与参数摘要', () => {
    const model = buildTrace([], reply({ segments: [{ type: 'tool', tool: card({
      key: 'task-1:call-2', callId: 'call-2', tool: 'phone_tap',
      args: { observationId: 'obs-1', x: 211, y: 780 },
    }) }] }));
    expect(model.items[0].name).toContain('phone_tap');
    expect(model.items[0].name).toContain('211');
  });

  it('只统计当前任务的事件，旧任务请求不串线', () => {
    const model = buildTrace([
      event(1, 'model_request', { id: 'old' }, 'task-0'),
      event(2, 'model_input_usage', { durationMs: 9000 }, 'task-0'),
      event(3, 'model_request', { id: 'req-1' }),
    ], reply());
    expect(model.counts.requests).toBe(1);
    expect(model.items).toHaveLength(1); // usage 缺失的 open 请求不产生条目
  });

  it('origin 取 userTs，事件早于 reply.timestamp 也能正确偏移', () => {
    const userTs = '2026-01-01T00:00:00.000Z';
    const request: WorkspaceEvent = {
      sequence: 3, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.000Z', id: 'req-1',
    };
    const usage: WorkspaceEvent = {
      sequence: 4, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:07.000Z',
      durationMs: 4000, stopReason: 'stop', usage: { input: 1, cacheRead: 0, output: 5 },
    };
    const model = buildTrace([request, usage], reply(), userTs);
    expect(model.origin).toBe(Date.parse(userTs));
    expect(model.items[0].startTime).toBe(3000);
    expect(model.items[0].endTime).toBe(7000);
  });

  it('与投影联动：rewind 后最近任务的事件归其 taskId', () => {
    const events: WorkspaceEvent[] = [
      event(1, 'user_message', { text: '旧' }, 'task-0'),
      event(2, 'task_completed', { durationMs: 10 }, 'task-0'),
      event(3, 'user_message', { text: '新', taskId: 'task-1' }, 'task-1'),
      event(4, 'history_rewound', { beforeSequence: 3 }, 'task-1'),
      event(5, 'task_started', {}, 'task-1'),
    ];
    const projection = projectEvents(events);
    const last = projection.items.findLast(item => item.type === 'reply');
    if (last?.type !== 'reply') throw new Error('no reply');
    const model = buildTrace(events, last.reply, '2026-01-01T00:00:03.000Z');
    expect(last.reply.taskId).toBe('task-1');
    expect(model.counts.requests).toBe(0);
  });

  it('counts.errors 取 reply.toolErrors', () => {
    const model = buildTrace([], reply({ toolErrors: 2, segments: [
      { type: 'tool', tool: card({ key: 'k1', callId: 'c1', status: 'error' }) },
      { type: 'tool', tool: card({ key: 'k2', callId: 'c2', status: 'done' }) },
    ] }));
    expect(model.counts).toEqual({ requests: 0, tools: 1, errors: 2 });
  });
});
