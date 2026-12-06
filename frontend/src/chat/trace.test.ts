import { describe, expect, it } from 'vitest';
import { buildConversationTrace, buildTrace } from './trace';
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

describe('buildConversationTrace 多轮时间线', () => {
  const event = (seq: number, name: string, taskId: string, at: string, fields: Record<string, unknown> = {}) =>
    ({ sequence: seq, timestamp: at, event: name, taskId, ...fields }) as WorkspaceEvent;

  it('同会话两轮：旧轮条目不消失、统一时间原点、每轮左上角徽章分组', () => {
    const events: WorkspaceEvent[] = [
      event(1, 'user_message', 'task-1', '2026-01-01T00:00:00.000Z', { text: '第一轮' }),
      event(2, 'task_started', 'task-1', '2026-01-01T00:00:01.000Z'),
      event(3, 'model_request', 'task-1', '2026-01-01T00:00:02.000Z', { id: 'req-1' }),
      event(4, 'model_input_usage', 'task-1', '2026-01-01T00:00:03.000Z', { durationMs: 1000, usage: { input: 10 } }),
      event(5, 'tool_execution_start', 'task-1', '2026-01-01T00:00:04.000Z', { tool: 'phone_observe', toolCallId: 'c1', args: {} }),
      event(6, 'tool_execution_end', 'task-1', '2026-01-01T00:00:05.000Z', { tool: 'phone_observe', toolCallId: 'c1', durationMs: 500, result: {} }),
      event(7, 'task_completed', 'task-1', '2026-01-01T00:00:06.000Z', { turns: 1, toolCalls: 1, toolErrors: 0, durationMs: 6000 }),
      event(8, 'user_message', 'task-2', '2026-01-01T00:01:00.000Z', { text: '第二轮' }),
      event(9, 'task_started', 'task-2', '2026-01-01T00:01:01.000Z'),
      event(10, 'model_request', 'task-2', '2026-01-01T00:01:02.000Z', { id: 'req-2' }),
      event(11, 'model_input_usage', 'task-2', '2026-01-01T00:01:03.000Z', { durationMs: 1000, usage: { input: 20 } }),
      event(12, 'tool_execution_start', 'task-2', '2026-01-01T00:01:04.000Z', { tool: 'phone_tap', toolCallId: 'c2', args: { x: 1, y: 2 } }),
      event(13, 'tool_execution_end', 'task-2', '2026-01-01T00:01:05.000Z', { tool: 'phone_tap', toolCallId: 'c2', durationMs: 500, result: {} }),
      event(14, 'task_completed', 'task-2', '2026-01-01T00:01:06.000Z', { turns: 1, toolCalls: 1, toolErrors: 0, durationMs: 6000 }),
    ];
    const projection = projectEvents(events);
    const model = buildConversationTrace(events, projection.items);
    // 两轮分组徽章，按顺序
    expect(model.groups?.map(group => group.name)).toEqual(['第 1 轮', '第 2 轮']);
    // 旧轮条目保留：第一轮的 user / model / tool 都还在
    expect(model.items.find(item => item.id === 'user-1')).toBeDefined();
    expect(model.items.find(item => item.id === 'model-4')).toBeDefined();
    expect(model.items.find(item => item.id === 'task-1:c1')).toBeDefined();
    // 新轮条目也在
    expect(model.items.find(item => item.id === 'user-8')).toBeDefined();
    expect(model.items.find(item => item.id === 'model-11')).toBeDefined();
    expect(model.items.find(item => item.id === 'task-2:c2')).toBeDefined();
    // 轮间空闲被压缩：第二轮紧接首轮（首轮 totalMs 6000 + 1000ms 间隔），不按墙上 60s 铺开。
    expect(model.origin).toBe(Date.parse('2026-01-01T00:00:00.000Z'));
    expect(model.items.find(item => item.id === 'user-8')?.startTime).toBe(7_000);
    expect(model.items.find(item => item.id === 'model-11')?.startTime).toBe(9_000);
    expect(model.totalMs).toBeGreaterThan(7_000);
    expect(model.totalMs).toBeLessThan(20_000);
    // 详情里的绝对时刻仍是真实的墙上时间，不受轴压缩影响
    expect(model.entries.get('user-8')?.at).toBe(Date.parse('2026-01-01T00:01:00.000Z'));
    // 计数累计两轮
    expect(model.counts).toEqual({ requests: 2, tools: 2, errors: 0 });
    // 分组 id 挂在各自轮的所有条目上
    const first = model.items.filter(item => item.groupId === 'round-1');
    const second = model.items.filter(item => item.groupId === 'round-2');
    expect(first).toHaveLength(3);
    expect(second).toHaveLength(3);
    // 条目仍按时间排序，详情可查（跨轮不串）
    const starts = model.items.map(item => item.startTime ?? 0);
    expect([...starts].sort((a, b) => a - b)).toEqual(starts);
    expect(model.entries.get('model-4')?.model?.usage).toMatchObject({ input: 10 });
    expect(model.entries.get('model-11')?.model?.usage).toMatchObject({ input: 20 });
    expect(model.entries.get('model-4')?.model?.round).toBe(1);
    expect(model.entries.get('model-11')?.model?.round).toBe(2);
    expect(model.entries.get('model-4')?.model?.cumulativeUsage).toMatchObject({ input: 10, totalInput: 10, totalTokens: 10 });
    expect(model.entries.get('model-11')?.model?.cumulativeUsage).toMatchObject({ input: 30, totalInput: 30, totalTokens: 30 });
    expect(model.entries.get('task-1:c1')?.card?.tool).toBe('phone_observe');
    expect(model.entries.get('task-2:c2')?.card?.tool).toBe('phone_tap');
  });

  it('多轮会话累计用量（含花费）跨轮累加截止到当前位置', () => {
    const events: WorkspaceEvent[] = [
      event(1, 'user_message', 'task-1', '2026-01-01T00:00:00.000Z', { text: '第一轮' }),
      event(2, 'model_request', 'task-1', '2026-01-01T00:00:01.000Z', { id: 'req-1' }),
      event(3, 'model_input_usage', 'task-1', '2026-01-01T00:00:02.000Z', {
        durationMs: 500, usage: { input: 100, cacheRead: 200, output: 30, cost: { total: 0.001 } },
      }),
      event(4, 'task_completed', 'task-1', '2026-01-01T00:00:03.000Z', { durationMs: 3000 }),
      event(5, 'user_message', 'task-2', '2026-01-01T00:01:00.000Z', { text: '第二轮' }),
      event(6, 'model_request', 'task-2', '2026-01-01T00:01:01.000Z', { id: 'req-2' }),
      event(7, 'model_input_usage', 'task-2', '2026-01-01T00:01:02.000Z', {
        durationMs: 500, usage: { input: 50, cacheRead: 500, output: 20, cost: { total: 0.002 } },
      }),
      event(8, 'task_completed', 'task-2', '2026-01-01T00:01:03.000Z', { durationMs: 3000 }),
    ];
    const projection = projectEvents(events);
    const model = buildConversationTrace(events, projection.items);
    expect(model.entries.get('model-3')?.model?.cumulativeUsage).toMatchObject({
      input: 100, cacheRead: 200, output: 30, totalInput: 300, totalTokens: 330, costSamples: 1,
    });
    expect(model.entries.get('model-3')?.model?.cumulativeUsage?.costTotal).toBeCloseTo(0.001, 9);
    expect(model.entries.get('model-7')?.model?.cumulativeUsage).toMatchObject({
      input: 150, cacheRead: 700, output: 50, totalInput: 850, totalTokens: 900, costSamples: 2,
    });
    expect(model.entries.get('model-7')?.model?.cumulativeUsage?.costTotal).toBeCloseTo(0.003, 9);
  });

  it('单会话只有一轮时不显示分组徽章（仍保持单轮布局）', () => {
    const events: WorkspaceEvent[] = [
      event(1, 'user_message', 'task-1', '2026-01-01T00:00:00.000Z', { text: '唯一一轮' }),
      event(2, 'task_started', 'task-1', '2026-01-01T00:00:01.000Z'),
      event(3, 'task_completed', 'task-1', '2026-01-01T00:00:02.000Z', { turns: 1, toolCalls: 0, toolErrors: 0, durationMs: 2000 }),
    ];
    const projection = projectEvents(events);
    const model = buildConversationTrace(events, projection.items);
    expect(model.groups).toBeUndefined();
    expect(model.items.every(item => item.groupId === undefined)).toBe(true);
  });

  it('rewind 后旧分支轮次不进入时间线', () => {
    const events: WorkspaceEvent[] = [
      event(1, 'user_message', 'task-1', '2026-01-01T00:00:00.000Z', { text: '旧' }),
      event(2, 'task_started', 'task-1', '2026-01-01T00:00:01.000Z'),
      event(3, 'user_message', 'task-2', '2026-01-01T00:00:10.000Z', { text: '待替换' }),
      event(4, 'history_rewound', 'task-2', '2026-01-01T00:00:11.000Z', { beforeSequence: 3 }),
      event(5, 'user_message', 'task-3', '2026-01-01T00:00:12.000Z', { text: '新' }),
      event(6, 'task_started', 'task-3', '2026-01-01T00:00:13.000Z'),
    ];
    const projection = projectEvents(events);
    const model = buildConversationTrace(events, projection.items);
    expect(model.groups?.map(group => group.name)).toEqual(['第 1 轮', '第 2 轮']);
    expect(model.items.some(item => item.id === 'user-3')).toBe(false);
    expect(model.items.some(item => item.id === 'user-5')).toBe(true);
  });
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
    expect(first?.id).toBe('model-4'); // 稳定 id 用于 URL 选中还原
    expect(model.entries.get('task-1:call-1')?.id).toBe('task-1:call-1');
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

  it('harness_context 事件统一生成 Harness 注入行：循环提醒携带注入正文与元数据', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 1, event: 'user_message', taskId: 'task-1', timestamp: '2026-01-01T00:00:00.000Z', text: '反复点击' },
      { sequence: 9, event: 'harness_context', taskId: 'task-1', timestamp: '2026-01-01T00:00:12.000Z',
        kind: 'loop_warning', title: '循环提醒', summary: 'phone_tap ×3',
        text: '循环提醒（phone_tap，连续 3 次）：连续调用相同工具且执行参数相同，可能陷入循环。',
        note: '提醒文本追加到最近一次工具结果的请求副本中，供模型自查。',
        meta: { tool: 'phone_tap', consecutiveCalls: 3 } },
      { sequence: 15, event: 'harness_context', taskId: 'task-1', timestamp: '2026-01-01T00:00:20.000Z',
        kind: 'loop_warning', title: '循环提醒', summary: 'phone_tap ×4',
        text: '循环提醒（phone_tap，连续 4 次）：连续调用相同工具且执行参数相同，可能陷入循环。',
        note: '提醒文本追加到最近一次工具结果的请求副本中，供模型自查。',
        meta: { tool: 'phone_tap', consecutiveCalls: 4 } },
      { sequence: 16, event: 'harness_context', taskId: 'task-0', timestamp: '2026-01-01T00:00:21.000Z',
        kind: 'loop_warning', title: '循环提醒', summary: '其他任务', meta: { tool: 'x', consecutiveCalls: 9 } },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    const harness = model.items.filter(item => item.id.startsWith('harness-'));
    expect(harness.map(item => item.name)).toEqual(['循环提醒 · phone_tap ×3', '循环提醒 · phone_tap ×4']);
    expect(model.entries.get('harness-9')).toMatchObject({
      kind: 'harness', label: '循环提醒', offset: 12000,
      note: '提醒文本追加到最近一次工具结果的请求副本中，供模型自查。',
      text: '循环提醒（phone_tap，连续 3 次）：连续调用相同工具且执行参数相同，可能陷入循环。',
      meta: { tool: 'phone_tap', consecutiveCalls: 3 },
    });
    expect(model.items.find(item => item.id === 'harness-15')?.startTime).toBe(20000);
  });

  it('harness_context 生成联网预算提醒行（软提醒与硬挡都成行）', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 1, event: 'user_message', taskId: 'task-1', timestamp: '2026-01-01T00:00:00.000Z', text: '调研' },
      { sequence: 7, event: 'harness_context', taskId: 'task-1', timestamp: '2026-01-01T00:00:08.000Z',
        kind: 'web_budget', title: '联网预算提醒', summary: '搜索 ×6 抓取 ×1',
        text: '预算提醒：这一轮包含 6 次搜索、1 次抓取。',
        note: '提醒文本附加在本轮第一个实际执行的联网工具结果中，随工具返回注入模型上下文。',
        meta: { batchSearches: 6, batchFetches: 1, warningCallId: 'call-1' } },
      { sequence: 8, event: 'harness_context', taskId: 'task-1', timestamp: '2026-01-01T00:00:09.000Z',
        kind: 'web_budget_block', title: '联网预算硬挡', summary: '搜索 500/500',
        text: '本任务已发起 500/500 次网页搜索；本次调用未发往联网服务。',
        note: '本次调用未发往联网服务；拦截说明以工具错误结果返回给模型。',
        meta: { toolKind: 'search', used: 500, limit: 500 } },
      { sequence: 9, event: 'harness_context', taskId: 'task-0', timestamp: '2026-01-01T00:00:10.000Z',
        kind: 'web_budget', title: '联网预算提醒', summary: '其他任务', meta: {} },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    const harness = model.items.filter(item => item.id.startsWith('harness-'));
    expect(harness.map(item => item.name)).toEqual(['联网预算提醒 · 搜索 ×6 抓取 ×1', '联网预算硬挡 · 搜索 500/500']);
    expect(model.entries.get('harness-7')).toMatchObject({
      kind: 'harness', label: '联网预算提醒', offset: 8000,
      text: '预算提醒：这一轮包含 6 次搜索、1 次抓取。',
      meta: { batchSearches: 6, warningCallId: 'call-1' },
    });
  });

  it('harness_context 生成附件清单注入、接管唤醒与 eval 落盘行', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 1, event: 'user_message', taskId: 'task-1', timestamp: '2026-01-01T00:00:00.000Z', text: '整理这些文件' },
      { sequence: 2, event: 'harness_context', taskId: 'task-1', timestamp: '2026-01-01T00:00:00.500Z',
        kind: 'attachments', title: '附件上下文注入', summary: '2 附件 · 1 图内联 · 1 图跳过',
        text: '附件清单（imageBlock 为随附图片的序号）：\n[{"artifactId":"a1","imageBlock":1}]',
        note: '附件清单拼接在用户消息正文之后注入模型上下文。',
        meta: { files: 2, inlineImages: 1, skippedImages: [{ name: 'big.png', reason: '超过单图字节预算（上限 10485760）' }] } },
      { sequence: 6, event: 'harness_context', taskId: 'task-1', timestamp: '2026-01-01T00:00:30.000Z',
        kind: 'takeover_wake', title: '接管唤醒', summary: '浏览器',
        text: '用户已在浏览器中完成接管操作，请调用 browser_observe 观察最新页面并继续处理。',
        note: '用户结束浏览器接管后，Harness 自动以该回答唤醒挂起的 ask_human。',
        meta: { toolCallId: 'call-9' } },
      { sequence: 11, event: 'harness_context', taskId: 'task-1', timestamp: '2026-01-01T00:01:00.000Z',
        kind: 'eval_spill', title: 'eval 结果落盘', summary: '.browser-eval/eval-1.json',
        text: 'browser_act eval 返回值超过内联上限，完整结果已保存至沙盒 /workspace/.browser-eval/eval-1.json。',
        note: '工具结果附带截断预览与取回指引。',
        meta: { sandboxPath: '/workspace/.browser-eval/eval-1.json', bytes: 34812 } },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    const harness = model.items.filter(item => item.id.startsWith('harness-'));
    expect(harness.map(item => item.name)).toEqual([
      '附件上下文注入 · 2 附件 · 1 图内联 · 1 图跳过',
      '接管唤醒 · 浏览器',
      'eval 结果落盘 · .browser-eval/eval-1.json',
    ]);
    const injection = model.entries.get('harness-2');
    expect(injection).toMatchObject({ kind: 'harness', label: '附件上下文注入', offset: 500 });
    expect(injection?.text).toContain('附件清单（imageBlock 为随附图片的序号）');
    expect(injection?.meta).toMatchObject({ files: 2, inlineImages: 1 });
  });

  it('harness_context 支持 subagent_report_wake 自动汇报唤醒标记', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 1, event: 'task_started', taskId: 'task-1', timestamp: '2026-01-01T00:00:00.000Z' },
      { sequence: 2, event: 'harness_context', taskId: 'task-1', timestamp: '2026-01-01T00:00:01.000Z',
        kind: 'subagent_report_wake', summary: '2 个后台任务待汇总',
        text: '后台子任务已完成，请向用户汇报结果。',
        meta: { batchId: 'b-1', taskIds: ['sub-1', 'sub-2'] } },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    const item = model.items.find(entry => entry.id === 'harness-2');
    expect(item?.name).toBe('后台任务汇报唤醒 · 2 个后台任务待汇总');
    expect(model.entries.get('harness-2')).toMatchObject({
      kind: 'harness',
      harnessKind: 'subagent_report_wake',
      label: '后台任务汇报唤醒',
      text: '后台子任务已完成，请向用户汇报结果。',
      meta: { batchId: 'b-1', taskIds: ['sub-1', 'sub-2'] },
    });
  });

  it('model_input 的投影摘要挂到对应模型条目；无变化时不挂', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 1, event: 'user_message', taskId: 'task-1', timestamp: '2026-01-01T00:00:00.000Z', text: '多步任务' },
      { sequence: 3, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.000Z', id: 'req-1' },
      { sequence: 4, event: 'model_input', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.100Z',
        projection: { original: { textBytes: 12345, images: [{}, {}, {}, {}, {}] }, projected: { textBytes: 4321, images: [{}] } } },
      { sequence: 5, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.000Z',
        durationMs: 3000, usage: { input: 5 } },
      { sequence: 6, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:07.000Z', id: 'req-2' },
      // 第二次请求投影前后一致：条目不带 projection，避免逐请求噪声。
      { sequence: 7, event: 'model_input', taskId: 'task-1', timestamp: '2026-01-01T00:00:07.100Z',
        projection: { original: { textBytes: 4321, images: [{}] }, projected: { textBytes: 4321, images: [{}] } } },
      { sequence: 8, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:09.000Z',
        durationMs: 2000, usage: { input: 5 } },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    expect(model.entries.get('model-5')?.model?.projection).toEqual({ textBytesBefore: 12345, textBytesAfter: 4321, imagesBefore: 5, imagesAfter: 1 });
    expect(model.entries.get('model-8')?.model?.projection).toBeUndefined();
  });

  it('解析 model_input 的方案 B 投影决策、prefixComparison 与 context_projection 事件', () => {
    const decision = {
      mode: 'watermark_sweep' as const,
      triggered: true,
      reason: 'image_watermark',
      imageWatermarkBefore: 18,
      domWatermarkBefore: 18,
      tailPrunedCount: 0,
      reclaimedImages: 6,
      reclaimedSnapshots: 2,
      reclaimedEstimatedTokens: 9600,
      estimatedContextTokens: 32000,
      contextBudgetTokens: 160000,
      maxUnprunedImages: 6,
      cacheRatio: 10,
    };
    const events: WorkspaceEvent[] = [
      { sequence: 1, event: 'user_message', taskId: 'task-1', timestamp: '2026-01-01T00:00:00.000Z', text: '浏览器检索' },
      { sequence: 2, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:01.000Z', id: 'req-1' },
      { sequence: 3, event: 'model_input', taskId: 'task-1', timestamp: '2026-01-01T00:00:01.050Z',
        projection: {
          original: { textBytes: 4096, images: [] },
          projected: { textBytes: 4096, images: [] },
          decision: { ...decision, mode: 'none', triggered: false, reclaimedImages: 0, reclaimedSnapshots: 0, reclaimedEstimatedTokens: 0 },
        },
        prefixComparison: { staticMatches: true, unchangedItems: 14, previousItems: 14, currentItems: 16, firstChangedItem: null } },
      { sequence: 4, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:02.000Z', durationMs: 1000, usage: { input: 20 } },
      { sequence: 5, event: 'harness_context', taskId: 'task-1', timestamp: '2026-01-01T00:00:02.500Z',
        kind: 'context_projection', title: '上下文水位线投影', summary: '清理 6 图 · 2 份大快照（约 9600 tok）',
        note: '达到图像/压力水位线，一次性占位回收并锁定游标。', meta: { reason: 'image_watermark', reclaimedImages: 6 } },
      { sequence: 6, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.000Z', id: 'req-2' },
      { sequence: 7, event: 'model_input', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.050Z',
        projection: {
          original: { textBytes: 24000, images: Array(7).fill({}) },
          projected: { textBytes: 12000, images: [{}] },
          decision,
        },
        prefixComparison: { staticMatches: true, unchangedItems: 18, previousItems: 30, currentItems: 32, firstChangedItem: 18 } },
      { sequence: 8, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:04.000Z', durationMs: 1000, usage: { input: 30 } },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    // 未裁剪且未触发时仅保留 projectionDecision 与 prefixComparison
    expect(model.entries.get('model-4')?.model?.projection).toBeUndefined();
    expect(model.entries.get('model-4')?.model?.projectionDecision).toEqual({
      ...decision, mode: 'none', triggered: false, reclaimedImages: 0, reclaimedSnapshots: 0, reclaimedEstimatedTokens: 0,
    });
    expect(model.entries.get('model-4')?.model?.prefixComparison).toEqual({
      staticMatches: true, unchangedItems: 14, previousItems: 14, currentItems: 16, firstChangedItem: null,
    });
    // 触发水位线投影后携带 decision 与 prefixComparison
    expect(model.entries.get('model-8')?.model?.projection).toEqual({
      textBytesBefore: 24000, textBytesAfter: 12000, imagesBefore: 7, imagesAfter: 1, decision,
    });
    expect(model.entries.get('model-8')?.model?.prefixComparison?.firstChangedItem).toBe(18);
    expect(model.items.find(item => item.id === 'harness-5')?.name).toBe('上下文水位线投影 · 清理 6 图 · 2 份大快照（约 9600 tok）');
    expect(model.entries.get('harness-5')?.harnessKind).toBe('context_projection');
  });

  it('助手正文配对到模型条目并成为行标签（真实顺序：usage 先于 assistant_message）', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 3, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.000Z', id: 'req-1' },
      { sequence: 4, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.000Z',
        stopReason: 'stop', durationMs: 3000, usage: { input: 5 } },
      { sequence: 5, event: 'assistant_message', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.000Z',
        text: '已找到番禺校区地铁路线', stopReason: 'stop', durationMs: 3000, usage: { input: 5 } },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    expect(model.entries.get('model-4')?.model?.text).toBe('已找到番禺校区地铁路线');
    expect(model.items.find(item => item.id === 'model-4')?.name).toBe('已找到番禺校区地铁路线');
  });

  it('回归：usage 先于 message 的连续多轮，最终回答不被误判为工具调用轮次', () => {
    // 复刻后端真实落盘顺序：每个请求 = model_request → assistant_delta* → model_input_usage → assistant_message
    // （create-session 的 observeUsage 订阅先于 run-task 的 writeSessionEvent 订阅）
    const content = [{ type: 'thinking', thinking: '最终思考' }, { type: 'text', text: '最终正文' }];
    const events: WorkspaceEvent[] = [
      // 第 1 轮：工具调用，只有 thinking
      { sequence: 3, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.000Z' },
      { sequence: 4, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:04.000Z', stopReason: 'toolUse', durationMs: 1000 },
      { sequence: 5, event: 'assistant_message', taskId: 'task-1', timestamp: '2026-01-01T00:00:04.000Z', text: '', thinking: '先观察屏幕', stopReason: 'toolUse' },
      // 第 2 轮：最终回答，带流式 delta，正文与 thinking 分属不同块
      { sequence: 6, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:05.000Z' },
      { sequence: 7, event: 'assistant_delta', taskId: 'task-1', timestamp: '2026-01-01T00:00:05.500Z', delta: '最终' },
      { sequence: 8, event: 'assistant_delta', taskId: 'task-1', timestamp: '2026-01-01T00:00:05.520Z', delta: '正文' },
      { sequence: 9, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.000Z', stopReason: 'stop', durationMs: 1000, usage: { input: 10, output: 20 } },
      { sequence: 10, event: 'assistant_message', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.000Z', text: '最终正文', thinking: '', content, stopReason: 'stop' },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    expect(model.entries.get('model-4')?.model).toMatchObject({ text: '', thinking: '先观察屏幕' });
    const last = model.entries.get('model-9')?.model;
    expect(last).toMatchObject({ text: '最终正文', thinking: '' });
    expect(last?.content).toEqual(content);
    expect(model.items.find(item => item.id === 'model-9')?.name).toBe('最终正文'); // 不再是「模型请求 #2」
  });

  it('无正文时助手行标签回退到思维链摘录，并保留 thinking 到详情（真实顺序）', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 3, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.000Z', id: 'req-1' },
      { sequence: 4, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.000Z',
        stopReason: 'toolUse', durationMs: 3000 },
      { sequence: 5, event: 'assistant_message', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.000Z',
        text: '', thinking: 'The user is asking in Chinese about how to mount disks persistently. Let me think...',
        stopReason: 'toolUse', durationMs: 3000 },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    const name = model.items.find(item => item.id === 'model-4')?.name ?? '';
    expect(name).toContain('The user is asking in Chinese');
    expect(name).not.toContain('模型请求 #');
    expect(model.entries.get('model-4')?.model?.thinking).toContain('mount disks persistently');
  });

  it('完整保留助手消息的全部内容块（含 toolCall 与签名）到详情', () => {
    const content = [
      { type: 'thinking', thinking: '思考', thinkingSignature: 'sig-think' },
      { type: 'text', text: '正文', textSignature: 'sig-text' },
      { type: 'toolCall', id: 'call-1', name: 'phone_tap', arguments: { x: 1 }, thoughtSignature: 'sig-tool' },
    ];
    const events: WorkspaceEvent[] = [
      { sequence: 3, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.000Z' },
      { sequence: 4, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.000Z' },
      { sequence: 5, event: 'assistant_message', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.000Z', content },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    expect(model.entries.get('model-4')?.model?.content).toEqual(content);
  });

  it('无正文且无思维链时才回退到模型请求编号（真实顺序）', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 3, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.000Z' },
      { sequence: 4, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.000Z' },
      { sequence: 5, event: 'assistant_message', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.000Z', text: '', thinking: '' },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    expect(model.items.find(item => item.id === 'model-4')?.name).toBe('模型请求 #1');
  });

  it('从请求窗口内的 delta 算首 token 延迟与两项速度（Prefill 速度 / 生成速度）', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 3, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.000Z' },
      { sequence: 4, event: 'assistant_delta', taskId: 'task-1', timestamp: '2026-01-01T00:00:05.000Z', delta: '你' },
      { sequence: 5, event: 'assistant_delta', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.500Z', delta: '好' },
      { sequence: 6, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:07.000Z',
        durationMs: 4000, usage: { input: 1, output: 30, cacheRead: 0, totalTokens: 40 } },
      { sequence: 7, event: 'assistant_message', taskId: 'task-1', timestamp: '2026-01-01T00:00:07.000Z', text: '你好' },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    const m = model.entries.get('model-6')?.model;
    expect(m?.ttftMs).toBe(2000);
    expect(m?.generationMs).toBe(2000); // 4000 总时长 − 2000 首 token 延迟
    expect(m?.prefillThroughput).toBeCloseTo(1 / 2, 1); // input=1 ÷ ttft=2s
    expect(m?.genThroughput).toBeCloseTo(29 / 2, 1); // (output 30 − 1) ÷ 生成 2s
    expect(m?.text).toBe('你好'); // 即便 assistant_message 排在 usage 之后也要配到正文
  });

  it('delta 挤在几毫秒内也不让吞吐量爆表（分母用总时长−TTFT，非 delta 跨度）', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 3, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:00.000Z' },
      // 100 个 delta 全落在 TTFT 附近几毫秒内（模拟上游整段返回后快速 flush）
      ...Array.from({ length: 100 }, (_, i) => ({
        sequence: 4 + i, event: 'assistant_delta', taskId: 'task-1',
        timestamp: `2026-01-01T00:00:03.${String(i).padStart(3, '0')}Z`, delta: 'x',
      })),
      { sequence: 200, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.353Z',
        durationMs: 3353, usage: { input: 8269, output: 357, cacheRead: 0, totalTokens: 8626 } },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    const m = model.entries.get('model-200')?.model;
    expect(m?.ttftMs).toBe(3000);
    expect(m?.generationMs).toBe(353); // 3353 − 3000，而非 100ms 的 delta 跨度
    expect(m?.prefillThroughput).toBeCloseTo(8269 / 3, 0); // input 8269 ÷ ttft 3s
    // 356/0.353=1008 超物理上限 500 → 判定计时被 flush 污染，回退 durationMs: 356/3.353≈106
    expect(m?.genThroughput).toBeCloseTo(356 / 3.353, 0);
    expect(m!.genThroughput!).toBeLessThan(500); // 不再出现爆表值
  });

  it('thinking/reasoning tokens 计入生成输出：分子用 output（含 reasoning），仅减首 token', () => {
    // output 已含 reasoning（SDK 口径：reasoning 是 output 子集）。reasoning=120 不额外排除。
    const events: WorkspaceEvent[] = [
      { sequence: 3, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.000Z' },
      { sequence: 4, event: 'assistant_delta', taskId: 'task-1', timestamp: '2026-01-01T00:00:04.000Z', delta: 'x' },
      { sequence: 5, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:08.000Z',
        durationMs: 5000, usage: { input: 100, output: 150, reasoning: 120, cacheRead: 0 } },
    ];
    const m = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z').entries.get('model-5')?.model;
    // (output 150 − 1) ÷ generation 4s = 37.25；reasoning 120 已含在 150 内，未被扣除
    expect(m?.genThroughput).toBeCloseTo(149 / 4, 1);
  });

  it('无 delta 时首 token 延迟等统计为 undefined（纯工具调用轮次）', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 3, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.000Z' },
      { sequence: 6, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:07.000Z', durationMs: 4000 },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    const m = model.entries.get('model-6')?.model;
    expect(m?.ttftMs).toBeUndefined();
    expect(m?.generationMs).toBeUndefined();
    expect(m?.prefillThroughput).toBeUndefined();
    expect(m?.genThroughput).toBeUndefined();
  });

  it('Prefill 速度分子含 cacheWrite；生成速度 output≤1 时无定义（非负）', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 3, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.000Z' },
      { sequence: 4, event: 'assistant_delta', taskId: 'task-1', timestamp: '2026-01-01T00:00:04.000Z', delta: 'x' },
      { sequence: 5, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.000Z',
        durationMs: 3000, usage: { input: 10, cacheRead: 100, cacheWrite: 20, output: 5 } },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    const m = model.entries.get('model-5')?.model;
    expect(m?.prefillThroughput).toBeCloseTo(30 / 1, 1); // (input 10 + cacheWrite 20) ÷ ttft 1s
    expect(m?.genThroughput).toBeCloseTo(4 / 2, 1); // (output 5 − 1) ÷ 生成 2s

    const single: WorkspaceEvent[] = [
      { sequence: 3, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.000Z' },
      { sequence: 4, event: 'assistant_delta', taskId: 'task-1', timestamp: '2026-01-01T00:00:04.000Z', delta: 'x' },
      { sequence: 5, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.000Z',
        durationMs: 3000, usage: { input: 10, output: 1 } },
    ];
    const singleM = buildTrace(single, reply(), '2026-01-01T00:00:00.000Z').entries.get('model-5')?.model;
    expect(singleM?.genThroughput).toBeUndefined(); // output−1=0，不产生非负无意义值
  });

  it('会话计时：对全部模型请求的 TTFT 与两项速度算 P50/P95/P99', () => {
    // 3 个请求，TTFT=1000/2000/4000ms；input=1000/2000/4000；output=20/80/320
    const events: WorkspaceEvent[] = [];
    const reqs = [
      { seq: 1, ttft: 1000, dur: 2000, out: 20, input: 1000 },
      { seq: 10, ttft: 2000, dur: 4000, out: 80, input: 2000 },
      { seq: 20, ttft: 4000, dur: 8000, out: 320, input: 4000 },
    ];
    for (const r of reqs) {
      events.push({ sequence: r.seq, event: 'model_request', taskId: 'task-1', timestamp: `2026-01-01T00:00:0${r.seq % 10}.000Z` });
      events.push({ sequence: r.seq + 1, event: 'assistant_delta', taskId: 'task-1', timestamp: new Date(Date.parse('2026-01-01T00:00:00.000Z') + r.ttft).toISOString(), delta: 'x' });
      events.push({ sequence: r.seq + 2, event: 'model_input_usage', taskId: 'task-1',
        timestamp: new Date(Date.parse('2026-01-01T00:00:00.000Z') + r.dur).toISOString(),
        durationMs: r.dur, usage: { input: r.input, output: r.out } });
    }
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    const stat = model.entries.get('model-3')?.model?.sessionTiming!;
    expect(stat.count).toBe(3);
    expect(stat.ttft.p50).toBe(2000); // 中位数 2000
    expect(stat.ttft.p95).toBe(3800); // 2000 + (4000-2000)*0.9
    expect(stat.ttft.p99).toBe(3960); // 2000 + (4000-2000)*0.98
    // Prefill 速度 = input ÷ ttft：1000/1=1000, 2000/2=1000, 4000/4=1000
    expect(stat.prefillThroughput.p50).toBeCloseTo(1000, 1);
    // 生成速度 = (output−1) ÷ (dur−ttft)：19/1=19, 79/2=39.5, 319/4=79.75
    expect(stat.genThroughput.p50).toBeCloseTo(39.5, 1);
    // 速度的高分位取低端（最慢=差情况），与 TTFT 高端相反：gen P95/P99 < P50
    expect(stat.genThroughput.p95).toBeLessThan(stat.genThroughput.p50);
    expect(stat.genThroughput.p99).toBeLessThanOrEqual(stat.genThroughput.p95);
    expect(stat.ttft.p95).toBeGreaterThan(stat.ttft.p50); // TTFT 仍是高端
    // 所有模型条目共享同一份会话统计
    expect(model.entries.get('model-12')?.model?.sessionTiming).toEqual(stat);
  });

  it('累计用量按请求顺序累加，截止本次请求（含本次）', () => {
    const usage1 = { input: 100, cacheRead: 200, cacheWrite: 0, output: 50, reasoning: 20, totalInput: 300, totalTokens: 350,
      cost: { input: 0.00001, output: 0.00002, cacheRead: 0.000003, cacheWrite: 0, total: 0.000033 } };
    const usage2 = { input: 10, cacheRead: 40, cacheWrite: 5, output: 8, reasoning: 3, totalInput: 55, totalTokens: 63,
      cost: { input: 0.000001, output: 0.000002, cacheRead: 0.000001, cacheWrite: 0.0000005, total: 0.0000045 } };
    const events: WorkspaceEvent[] = [
      { sequence: 1, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:01.000Z' },
      { sequence: 2, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:02.000Z', usage: usage1 },
      { sequence: 3, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:03.000Z' },
      { sequence: 4, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:04.000Z', usage: usage2 },
    ];
    const model = buildTrace(events, reply(), '2026-01-01T00:00:00.000Z');
    expect(model.entries.get('model-2')?.model?.cumulativeUsage).toMatchObject({ input: 100, cacheRead: 200, output: 50 });
    expect(model.entries.get('model-4')?.model?.cumulativeUsage).toMatchObject({ input: 110, cacheRead: 240, cacheWrite: 5, output: 58, reasoning: 23, totalInput: 355, totalTokens: 413 });
    // 花费随用量累计（嵌套 cost 展开为扁平 costTotal）。
    expect(model.entries.get('model-4')?.model?.cumulativeUsage?.costTotal).toBeCloseTo(0.0000375, 9);
  });

  it('工具调用按事件窗口归属到触发它的模型请求，供预览行展示', () => {
    const tool1 = card({ key: 'task-1:c1', callId: 'c1', tool: 'bash', args: { command: 'pwd' }, startedAt: '2026-01-01T00:00:04.000Z' });
    const tool2 = card({ key: 'task-1:c2', callId: 'c2', tool: 'bash', args: { command: 'ls' }, startedAt: '2026-01-01T00:00:09.000Z' });
    const events: WorkspaceEvent[] = [
      { sequence: 1, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:01.000Z' },
      { sequence: 2, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:02.000Z', usage: { output: 1 } },
      { sequence: 3, event: 'tool_execution_start', taskId: 'task-1', timestamp: '2026-01-01T00:00:04.000Z', toolCallId: 'c1', tool: 'bash' },
      { sequence: 4, event: 'model_request', taskId: 'task-1', timestamp: '2026-01-01T00:00:06.000Z' },
      { sequence: 5, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-01-01T00:00:07.000Z', usage: { output: 1 } },
      { sequence: 6, event: 'tool_execution_start', taskId: 'task-1', timestamp: '2026-01-01T00:00:09.000Z', toolCallId: 'c2', tool: 'bash' },
    ];
    const model = buildTrace(events, reply({ segments: [
      { type: 'tool', tool: tool1 }, { type: 'tool', tool: tool2 },
    ] }), '2026-01-01T00:00:00.000Z');
    expect(model.entries.get('model-2')?.model?.tools?.map(t => t.callId)).toEqual(['c1']);
    expect(model.entries.get('model-5')?.model?.tools?.map(t => t.callId)).toEqual(['c2']);
  });

  it('0ms 工具有明确 endTime（零宽 sliver），不产生渐隐长条', () => {
    const model = buildTrace([], reply({ segments: [{ type: 'tool', tool: card({
      key: 'task-1:call-3', callId: 'call-3', tool: 'task_plan', durationMs: 0,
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

  it('模型请求失败（stopReason=error）标红、显示失败原因并计入错误数', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 1, event: 'user_message', taskId: 'task-1', timestamp: '2026-12-03T06:30:17.815Z', text: '查询' },
      { sequence: 8, event: 'model_request', taskId: 'task-1', timestamp: '2026-12-03T06:30:18.099Z', id: 'req-1', model: 'gpt-5' },
      { sequence: 10, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-12-03T06:30:18.880Z',
        stopReason: 'error', durationMs: 783, usage: { input: 0, output: 0 } },
      { sequence: 11, event: 'assistant_message', taskId: 'task-1', timestamp: '2026-12-03T06:30:18.881Z',
        stopReason: 'error', errorMessage: 'Request timed out.', text: '' },
    ];
    const model = buildTrace(events, reply({ segments: [], toolCalls: 0, toolErrors: 0 }), '2026-12-03T06:30:17.815Z');
    const item = model.items.find(i => i.id === 'model-10');
    expect(item?.color).toBe('#ef4444');
    expect(item?.name).toBe('请求失败 · Request timed out.');
    expect(model.entries.get('model-10')?.model).toMatchObject({
      stopReason: 'error', errorMessage: 'Request timed out.',
    });
    expect(model.counts.errors).toBe(1);
  });

  it('工具返回错误且 tool_execution_end 缺失 durationMs 时按时间戳差值收口，不再无限拉虚线', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 1, event: 'user_message', taskId: 'task-1', timestamp: '2026-12-03T06:31:10.000Z', text: '保存文件' },
      { sequence: 2, event: 'task_started', taskId: 'task-1', timestamp: '2026-12-03T06:31:10.100Z' },
      { sequence: 171, event: 'tool_execution_start', taskId: 'task-1', timestamp: '2026-12-03T06:31:11.060Z',
        toolCallId: 'call-save', tool: 'artifact_save', args: {} },
      { sequence: 172, event: 'tool_execution_end', taskId: 'task-1', timestamp: '2026-12-03T06:31:11.065Z',
        toolCallId: 'call-save', tool: 'artifact_save', isError: true, result: null,
        modelOutput: { text: 'Validation failed for tool "artifact_save"', images: 0 } },
      { sequence: 173, event: 'task_completed', taskId: 'task-1', timestamp: '2026-12-03T06:31:15.000Z',
        turns: 1, toolCalls: 1, toolErrors: 1, durationMs: 4900 },
    ];
    const proj = projectEvents(events);
    const taskReply = proj.items.findLast(i => i.type === 'reply')!;
    if (taskReply.type !== 'reply') throw new Error('no reply');
    const toolSeg = taskReply.reply.segments.find(s => s.type === 'tool');
    expect(toolSeg?.type === 'tool' && toolSeg.tool.durationMs).toBe(5);
    const model = buildTrace(events, taskReply.reply, '2026-12-03T06:31:10.000Z');
    const item = model.items.find(i => i.id === 'task-1:call-save');
    expect(item?.startTime).toBe(1060);
    expect(item?.endTime).toBe(1065);
    expect(item?.color).toBe('#ef4444');
  });

  it('harness_context(kind=compaction) 渲染为上下文压缩条目，且无 model_request 的投影历史轮次正常构建', () => {
    const events: WorkspaceEvent[] = [
      { sequence: 1, event: 'user_message', taskId: 'task-1', timestamp: '2026-12-06T09:00:00.000Z', text: '继续任务' },
      { sequence: 2, event: 'harness_context', taskId: 'task-1', timestamp: '2026-12-06T09:00:01.000Z',
        kind: 'compaction', title: '上下文压缩', summary: '120k → 24k tok', note: 'Pi 原生自动压缩已触发' },
      { sequence: 3, event: 'assistant_message', taskId: 'task-1', timestamp: '2026-12-06T09:00:03.000Z',
        model: 'deepseek-flash', text: '已继续处理', stopReason: 'stop', durationMs: 1800,
        content: [{ type: 'text', text: '已继续处理' }],
        usage: { input: 2000, cacheRead: 1800, output: 120, totalInput: 3800, totalTokens: 3920 } },
      { sequence: 4, event: 'model_input_usage', taskId: 'task-1', timestamp: '2026-12-06T09:00:03.000Z',
        stopReason: 'stop', durationMs: 1800,
        usage: { input: 2000, cacheRead: 1800, output: 120, totalInput: 3800, totalTokens: 3920 } },
      { sequence: 5, event: 'task_completed', taskId: 'task-1', timestamp: '2026-12-06T09:00:03.100Z',
        turns: 1, toolCalls: 0, toolErrors: 0, durationMs: 3100 },
    ];
    const proj = projectEvents(events);
    const taskReply = proj.items.findLast(i => i.type === 'reply');
    if (!taskReply || taskReply.type !== 'reply') throw new Error('no reply');
    const model = buildTrace(events, taskReply.reply, '2026-12-06T09:00:00.000Z');
    const compactionItem = model.items.find(i => i.id === 'harness-2');
    expect(compactionItem?.name).toBe('上下文压缩 · 120k → 24k tok');
    expect(compactionItem?.color).toBe('#818cf8');
    expect(model.entries.get('harness-2')).toMatchObject({
      kind: 'harness', harnessKind: 'compaction', label: '上下文压缩', note: 'Pi 原生自动压缩已触发',
    });
    const modelEntry = [...model.entries.values()].find(e => e.kind === 'model');
    expect(modelEntry?.model?.usage).toMatchObject({ input: 2000, cacheRead: 1800, output: 120 });
    expect(modelEntry?.model?.prefixComparison).toBeUndefined();
    expect(modelEntry?.model?.requestId).toBeUndefined();
  });
});
