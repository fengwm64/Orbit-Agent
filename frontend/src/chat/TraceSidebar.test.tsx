import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api } from '../app/api';
import type { Observation, ToolMetadata, WorkspaceEvent } from '../app/types';
import { clearObservationCache } from '../device/useObservation';
import { TraceSidebar } from './TraceSidebar';
import { buildTrace } from './trace';
import { projectEvents, type ToolCall } from './projection';
import type { TraceEntry } from './trace';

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
  event(5, 'model_input_usage', { stopReason: 'toolUse', durationMs: 4000, usage: { input: 100, cacheRead: 50, cacheWrite: 0, output: 20, reasoning: 12, totalInput: 150, totalTokens: 170,
    cost: { input: 0.00001, output: 0.00002, cacheRead: 0.000005, cacheWrite: 0, total: 0.000035 } } }),
  event(6, 'tool_execution_start', { tool: 'phone_observe', toolCallId: 'call-1', args: { hint: '全屏' } }),
  event(7, 'tool_execution_end', { tool: 'phone_observe', toolCallId: 'call-1', durationMs: 800, result: { kind: 'phone_observation' },
    modelOutput: { text: '观察：obs-1\n截图尺寸：720 × 1600\n可操作：是', images: 1 } }),
  event(8, 'task_completed', { turns: 1, toolCalls: 1, toolErrors: 0, durationMs: 6000 }),
];
const projection = projectEvents(events);
const lastItem = projection.items.findLast(item => item.type === 'reply');
const reply = lastItem?.type === 'reply' ? lastItem.reply : undefined!;
const model = buildTrace(events, reply, '2026-01-01T00:00:00.000Z');

const observedEvents: WorkspaceEvent[] = events.map(item => item.event === 'tool_execution_end' ? {
  ...item,
  observation: { id: 'obs-1', observationId: 'obs-1', capturedAt: '2026-01-01T00:00:07.000Z',
    image: { width: 720, height: 1600 }, screen: { width: 1080, height: 2400 } },
} : item);
const observedProjection = projectEvents(observedEvents);
const observedReply = observedProjection.items.findLast(item => item.type === 'reply');
const observedModel = buildTrace(observedEvents,
  observedReply?.type === 'reply' ? observedReply.reply : undefined!, '2026-01-01T00:00:00.000Z');

const tools: ToolMetadata[] = [{
  name: 'phone_observe', label: '观察手机',
  description: '返回当前手机截图（PNG Base64）和统一观察。',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
}];

const observation: Observation = {
  id: 'obs-1', observationId: 'obs-1', capturedAt: '2026-01-01T00:00:07.000Z',
  image: { width: 720, height: 1600 }, screen: { width: 1080, height: 2400 },
  screenshot: { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
  screenshotAvailable: true, actionable: true, stability: 'stable',
};

const tapCard: ToolCall = {
  key: 'task-1:tap-1', callId: 'tap-1', tool: 'phone_tap',
  args: { observationId: 'obs-1', reason: '点击输入框', x: 30, y: 40 },
  result: { status: 'completed', afterObservation: { observationId: 'obs-after' } },
  modelOutput: { text: '设备动作：已提交（请用新观察核验任务效果）。\n观察：obs-after', images: 1 },
  summary: '已完成', initialSummary: '', startedAt: '2026-01-01T00:00:05.000Z',
  status: 'done', durationMs: 400,
  observation: { id: 'obs-1', observationId: 'obs-1', capturedAt: '2026-01-01T00:00:07.000Z',
    image: { width: 720, height: 1600 }, screen: { width: 1080, height: 2400 } },
  afterObservation: { id: 'obs-after', observationId: 'obs-after', capturedAt: '2026-01-01T00:00:08.000Z',
    image: { width: 720, height: 1600 }, screen: { width: 1080, height: 2400 } },
  taps: [{ callId: 'tap-1', x: 30, y: 40, kind: 'tap', status: 'ok' }],
};
const tapEntry: TraceEntry = { id: 'tap-entry', kind: 'tool', card: tapCard, at: Date.parse('2026-01-01T00:00:05.000Z') };
const mismatchedTapEntry: TraceEntry = { id: 'mismatched-tap', kind: 'tool', at: Date.parse('2026-01-01T00:00:05.000Z'),
  card: { ...tapCard, observation: { ...tapCard.observation!, id: 'obs-after', observationId: 'obs-after' } } };
const inlineTimingEntry: TraceEntry = { id: 'inline-timing', kind: 'tool',
  card: { ...tapCard, observation: undefined, taps: [] } };

beforeEach(() => clearObservationCache());
afterEach(() => vi.restoreAllMocks());

const noop = vi.fn();

describe('TraceSidebar 调用详情侧边栏', () => {
  it('工具条目：概述/参数/返回/计时标签页（参数在前），返回显示模型收到的返回', async () => {
    const user = userEvent.setup();
    render(<TraceSidebar conversationId="c" entry={model.entries.get('task-1:call-1')!}
      onClose={noop} onObservation={noop} />);
    const sidebar = document.querySelector('.trace-sidebar')!;
    expect(sidebar).toHaveTextContent('观察手机界面');
    expect(sidebar).toHaveTextContent('概述');
    const tabNames = [...document.querySelectorAll('.trace-tabs button')].map(node => node.textContent);
    expect(tabNames).toEqual(['概述', '参数', '返回', 'Schema', '计时']);
    await user.click(screen.getByRole('tab', { name: '参数' }));
    expect(sidebar).toHaveTextContent('全屏');
    expect(document.querySelector('.trace-detail-body h4')).toBeNull();
    await user.click(screen.getByRole('tab', { name: '返回' }));
    // 返回页是模型实际收到的 content 文本，不是 details 诊断数据
    expect(sidebar).toHaveTextContent('模型收到的返回');
    expect(sidebar).toHaveTextContent('截图尺寸：720 × 1600');
    expect(sidebar).not.toHaveTextContent('phone_observation');
  });

  it('工具概述：工具返回/调用参数/Schema/计时 小标题可跳到对应标签页', async () => {
    const user = userEvent.setup();
    render(<TraceSidebar conversationId="c" entry={model.entries.get('task-1:call-1')!} tools={tools}
      onClose={noop} onObservation={noop} />);
    for (const [jump, tab] of [['工具返回', '返回'], ['工具调用参数', '参数'], ['Schema', 'Schema'], ['计时', '计时']] as const) {
      await user.click(screen.getByRole('tab', { name: '概述' }));
      await user.click(screen.getByRole('button', { name: jump }));
      expect(screen.getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true');
    }
  });

  it('Schema 标签页：展示后端工具名、标签、完整描述与参数 schema', async () => {
    const user = userEvent.setup();
    render(<TraceSidebar conversationId="c" entry={model.entries.get('task-1:call-1')!} tools={tools}
      onClose={noop} onObservation={noop} />);
    await user.click(screen.getByRole('tab', { name: 'Schema' }));
    const sidebar = document.querySelector('.trace-sidebar')!;
    expect(sidebar).toHaveTextContent('phone_observe');
    expect(sidebar).toHaveTextContent('观察手机');
    expect(sidebar).toHaveTextContent('返回当前手机截图');
    expect(sidebar).toHaveTextContent('"additionalProperties": false');
    expect(sidebar.querySelector('.trace-detail-body h4')).toBeNull();
  });

  it('观察工具：概述显示观察截图小卡（可放大），不与点击对比混淆', async () => {
    const user = userEvent.setup();
    const spy = vi.spyOn(api, 'observation').mockResolvedValue(observation);
    render(<TraceSidebar conversationId="c" entry={observedModel.entries.get('task-1:call-1')!} tools={tools}
      onClose={noop} onObservation={noop} />);
    const sidebar = document.querySelector('.trace-sidebar')!;
    expect(sidebar).not.toHaveTextContent('点击对比'); // observe 不是点击，无对比栏
    expect(sidebar).toHaveTextContent('观察截图');
    await screen.findByAltText('观察截图');
    // 观察截图属于工具返回，必须渲染在 trace-model-output 内（不是独立诊断块）。
    expect(sidebar.querySelector('.trace-model-output .trace-shot')).not.toBeNull();
    expect(sidebar.querySelector('.trace-model-output .trace-model-text')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: '放大查看观察截图' }));
    const lightbox = document.querySelector('.trace-lightbox')!;
    expect(lightbox.querySelector('img')).not.toBeNull();
    expect(lightbox.querySelector('strong')).toHaveTextContent('观察截图');
    await user.click(lightbox);
    expect(document.querySelector('.trace-lightbox')).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('返回页：模型收到的文本返回与观察截图并列，诊断数据不出现', async () => {
    const user = userEvent.setup();
    const spy = vi.spyOn(api, 'observation').mockResolvedValue(observation);
    render(<TraceSidebar conversationId="c" entry={observedModel.entries.get('task-1:call-1')!} tools={tools}
      onClose={noop} onObservation={noop} />);
    const sidebar = document.querySelector('.trace-sidebar')!;
    await user.click(screen.getByRole('tab', { name: '返回' }));
    expect(screen.getByRole('tab', { name: '返回' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByAltText('模型收到的观察截图')).toBeInTheDocument();
    // 文本与观察截图同属模型收到的返回，二者都在 trace-model-output 里。
    const output = sidebar.querySelector('.trace-detail-body .trace-model-output')!;
    expect(output.querySelector('.trace-model-text')).not.toBeNull();
    expect(output.querySelector('.observation-view')).not.toBeNull();
    expect(sidebar).toHaveTextContent('在手机面板查看');
    expect(sidebar).toHaveTextContent('观察：obs-1');
    expect(sidebar).not.toHaveTextContent('phone_observation');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('工具计时标签页：只展示开始时间与总时长，不出现模型指标', async () => {
    const user = userEvent.setup();
    render(<TraceSidebar conversationId="c" entry={model.entries.get('task-1:call-1')!} tools={tools}
      onClose={noop} onObservation={noop} />);
    await user.click(screen.getByRole('tab', { name: '计时' }));
    const sidebar = document.querySelector('.trace-sidebar')!;
    expect(sidebar).toHaveTextContent('开始时间');
    expect(sidebar).toHaveTextContent('总时长');
    expect(sidebar).not.toHaveTextContent('首 token 延迟');
    expect(sidebar.querySelector('.trace-detail-body h4')).toBeNull();
  });

  it('点击工具：概述显示点击对比两图（前图带 pin），返回页先工具结果后动作后观察', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'observation').mockImplementation(async (_conversationId, observationId) =>
      observationId === 'obs-after' ? { ...observation, id: 'obs-after', observationId: 'obs-after' } : observation);
    render(<TraceSidebar conversationId="c" entry={tapEntry} tools={tools}
      onClose={noop} onObservation={noop} />);
    const sidebar = document.querySelector('.trace-sidebar')!;
    const shots = await screen.findAllByAltText(/^点击(位置|后)$/);
    expect(shots).toHaveLength(2);
    expect(sidebar).toHaveTextContent('点击对比');
    expect(document.querySelectorAll('.trace-shot .tap-pin')).toHaveLength(1);
    const compareBlock = screen.getByRole('button', { name: /^点击对比$/ }).closest('.trace-block')!;
    const labels = [...compareBlock.querySelectorAll('.trace-shot-label')].map(node => node.textContent);
    expect(labels).toEqual(['点击位置', '点击后']);
    await user.click(screen.getByRole('tab', { name: '返回' }));
    expect(sidebar).toHaveTextContent('模型收到的返回');
    expect(sidebar).toHaveTextContent('动作后观察');
    expect(sidebar).not.toHaveTextContent('status');
    const resultPre = sidebar.querySelector('.trace-detail-body pre')!;
    const observationView = sidebar.querySelector('.observation-view')!;
    expect(resultPre.compareDocumentPosition(observationView) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelectorAll('.observation-view .tap-pin')).toHaveLength(0);
  });

  it('点击对比栏：小截图点击在浮层放大本图，不跳转标签页', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'observation').mockImplementation(async (_conversationId, observationId) =>
      observationId === 'obs-after' ? { ...observation, id: 'obs-after', observationId: 'obs-after' } : observation);
    render(<TraceSidebar conversationId="c" entry={tapEntry} tools={tools}
      onClose={noop} onObservation={noop} />);
    await screen.findAllByAltText(/^点击(位置|后)$/);
    expect(document.querySelector('.trace-lightbox')).toBeNull();
    await user.click(screen.getByRole('button', { name: '放大查看点击位置' }));
    // 不切 tab，浮层 portal 到 body 展示同一张图（含点击标记）
    expect(screen.getByRole('tab', { name: '概述' })).toHaveAttribute('aria-selected', 'true');
    const lightbox = document.querySelector('.trace-lightbox')!;
    expect(lightbox.querySelector('img')).not.toBeNull();
    expect(lightbox.querySelectorAll('.tap-pin')).toHaveLength(1);
    expect(lightbox.querySelector('strong')).toHaveTextContent('点击位置');
    // 遮罩点击与 Esc 都能关闭
    await user.click(lightbox);
    expect(document.querySelector('.trace-lightbox')).toBeNull();
    await user.click(screen.getByRole('button', { name: '放大查看点击位置' }));
    await user.keyboard('{Escape}');
    expect(document.querySelector('.trace-lightbox')).toBeNull();
  });

  it('观察引用与 tap 绑定不一致时，不渲染点击对比栏，返回页也不画 pin', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'observation').mockResolvedValue({ ...observation, id: 'obs-after', observationId: 'obs-after' });
    render(<TraceSidebar conversationId="c" entry={mismatchedTapEntry} tools={tools}
      onClose={noop} onObservation={noop} />);
    const sidebar = document.querySelector('.trace-sidebar')!;
    expect(sidebar).not.toHaveTextContent('点击对比');
    await user.click(screen.getByRole('tab', { name: '返回' }));
    expect(document.querySelectorAll('.observation-view .tap-pin')).toHaveLength(0);
    expect(sidebar).not.toHaveTextContent('点击位置（1）');
  });

  it('切换条目时回到概述，不残留上一工具的 Schema 标签', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<TraceSidebar conversationId="c" entry={model.entries.get('task-1:call-1')!} tools={tools}
      onClose={noop} onObservation={noop} />);
    await user.click(screen.getByRole('tab', { name: 'Schema' }));
    expect(screen.getByRole('tab', { name: 'Schema' })).toHaveAttribute('aria-selected', 'true');
    rerender(<TraceSidebar conversationId="c" entry={model.entries.get('user-1')!} tools={tools}
      onClose={noop} onObservation={noop} />);
    const sidebar = document.querySelector('.trace-sidebar')!;
    expect(sidebar).toHaveTextContent('观察手机并整理关键信息');
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('切换工具条目时也回到概述，而不是保留上一工具的 Schema', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'observation').mockResolvedValue(observation);
    const { rerender } = render(<TraceSidebar conversationId="c" entry={model.entries.get('task-1:call-1')!} tools={tools}
      onClose={noop} onObservation={noop} />);
    await user.click(screen.getByRole('tab', { name: 'Schema' }));
    rerender(<TraceSidebar conversationId="c" entry={tapEntry} tools={tools}
      onClose={noop} onObservation={noop} />);
    expect(screen.getByRole('tab', { name: '概述' })).toHaveAttribute('aria-selected', 'true');
    expect(document.querySelector('.trace-sidebar')).toHaveTextContent('点击对比');
  });

  it('全屏侧边栏没有手机面板时不渲染「在手机面板查看」', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'observation').mockResolvedValue(observation);
    render(<TraceSidebar conversationId="c" entry={observedModel.entries.get('task-1:call-1')!} tools={tools}
      onClose={noop} />);
    await user.click(screen.getByRole('tab', { name: '返回' }));
    expect(screen.queryByText('在手机面板查看')).toBeNull();
    expect(document.querySelector('.trace-sidebar')).toHaveTextContent('观察：obs-1');
    expect(await screen.findByAltText('模型收到的观察截图')).toBeInTheDocument();
  });

  it('消息流工具条目没有 at 时，用卡片 startedAt 兜底开始时间', async () => {
    const user = userEvent.setup();
    render(<TraceSidebar conversationId="c" entry={inlineTimingEntry} tools={tools}
      onClose={noop} onObservation={noop} />);
    await user.click(screen.getByRole('tab', { name: '计时' }));
    const first = document.querySelector('.trace-sidebar .trace-kv')!;
    expect(first).toHaveTextContent('开始时间');
    expect(first).not.toHaveTextContent('—');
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
    // 本次请求与会话累计都显示花费（小额 6 位小数）。
    const costRows = sidebar.querySelectorAll('.trace-usage-cost');
    expect(costRows).toHaveLength(2);
    expect(costRows[0]).toHaveTextContent('$0.000035');
    expect(costRows[1]).toHaveTextContent('$0.000035');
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

  it('Harness 注入条目：概述含层级与说明，注入正文与关联元数据完整可查', () => {
    const entry: TraceEntry = { id: 'harness-2', kind: 'harness', label: '附件上下文注入',
      at: Date.parse('2026-01-01T00:00:00.500Z'), offset: 500,
      note: '附件清单拼接在用户消息正文之后注入模型上下文；imageBlock 标记的图片另以内联图片块随本轮请求发送。',
      text: '附件清单（imageBlock 为随附图片的序号）：\n[{"artifactId":"a1","imageBlock":1}]',
      meta: { files: 2, inlineImages: 1, skippedImages: [{ name: 'big.png', reason: '超过单图字节预算' }] } };
    render(<TraceSidebar conversationId="c" entry={entry} onClose={noop} onObservation={noop} />);
    const sidebar = document.querySelector('.trace-sidebar')!;
    expect(sidebar).toHaveTextContent('附件上下文注入');
    expect(sidebar).toHaveTextContent('Harness 注入');
    expect(sidebar).toHaveTextContent('说明');
    expect(sidebar).toHaveTextContent('注入正文');
    expect(sidebar).toHaveTextContent('imageBlock'); // 注入给模型的确切清单正文
    expect(sidebar).toHaveTextContent('关联元数据');
    expect(sidebar).toHaveTextContent('skippedImages'); // 元数据 JSON 预览
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('模型条目概述显示上下文投影裁剪对比（字节与图片数）', () => {
    const entry: TraceEntry = { id: 'model-p', kind: 'model', at: Date.parse('2026-01-01T00:00:03.000Z'), offset: 3000,
      model: { name: 'gpt-6-luna', no: 1,
        projection: { textBytesBefore: 12345, textBytesAfter: 4321, imagesBefore: 5, imagesAfter: 1 } } };
    render(<TraceSidebar conversationId="c" entry={entry} onClose={noop} onObservation={noop} />);
    const sidebar = document.querySelector('.trace-sidebar')!;
    expect(sidebar).toHaveTextContent('上下文投影');
    expect(sidebar).toHaveTextContent('12.1 KB → 4.2 KB');
    expect(sidebar).toHaveTextContent('图片 5 → 1 张');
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

  it('失败的模型请求：显示红色错误徽章与错误信息（概述与预览页均可见）', async () => {
    const user = userEvent.setup();
    const entry: TraceEntry = {
      id: 'model-10', kind: 'model', at: Date.parse('2026-12-03T06:30:18.099Z'), offset: 284,
      model: { name: 'gpt-5', no: 1, durationMs: 783, stopReason: 'error', errorMessage: 'Request timed out.', content: [] },
    };
    render(<TraceSidebar conversationId="c" entry={entry} onClose={noop} onObservation={noop} />);
    const sidebar = document.querySelector('.trace-sidebar')!;
    expect(sidebar.querySelector('.trace-badge.error')).toHaveTextContent('错误');
    expect(sidebar).toHaveTextContent('错误信息');
    expect(sidebar).toHaveTextContent('Request timed out.');
    await user.click(screen.getByRole('tab', { name: '预览' }));
    expect(sidebar).toHaveTextContent('Request timed out.');
  });
});
