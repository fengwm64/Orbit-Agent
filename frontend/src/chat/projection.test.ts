import { describe, expect, it } from 'vitest';
import { describeArgs, projectEvents } from './projection';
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
});
