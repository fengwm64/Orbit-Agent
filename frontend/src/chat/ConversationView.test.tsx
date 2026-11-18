import { describe, expect, it, vi, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { ConversationView } from './ConversationView';
import type { Projection, TaskReply, ToolCall } from './projection';

const toolCall = (): ToolCall => ({
  key: 't1:c1', callId: 'c1', tool: 'phone_tap', args: {}, result: undefined,
  summary: '点击截图 (10, 10)', initialSummary: '点击截图 (10, 10)', startedAt: '2026-11-18T00:00:00Z',
  status: 'done', taps: [],
});
const reply = (state: TaskReply['state']): TaskReply => ({
  taskId: 't1', timestamp: '2026-11-18T00:00:00Z', state, toolCalls: 1, toolErrors: 0,
  segments: [{ type: 'tool', tool: toolCall() }],
});
const projection = (state: TaskReply['state']): Projection => ({
  items: [{ type: 'reply', reply: reply(state) }],
  observations: {}, screens: {}, taps: {}, turns: 1, calls: 1, cache: 0, input: 0,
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
    render(<ConversationView conversationId="c" projection={projection('cancelled')} editingEnabled={false} onPrompt={noop} onEdit={noop} onObservation={noop} />);
    expect(document.querySelector('.execution-process')).toHaveAttribute('open');
  });

  it('移动端：已取消任务默认折叠', () => {
    stubMatchMedia(true);
    render(<ConversationView conversationId="c" projection={projection('cancelled')} editingEnabled={false} onPrompt={noop} onEdit={noop} onObservation={noop} />);
    expect(document.querySelector('.execution-process')).not.toHaveAttribute('open');
  });

  it('移动端：运行中任务仍默认展开', () => {
    stubMatchMedia(true);
    render(<ConversationView conversationId="c" projection={projection('running')} editingEnabled={false} onPrompt={noop} onEdit={noop} onObservation={noop} />);
    expect(document.querySelector('.execution-process')).toHaveAttribute('open');
  });
});
