import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskDock } from './TaskDock';
import type { TaskReply } from './projection';

const reply = (state: TaskReply['state']): TaskReply => ({
  taskId: 't1', timestamp: '2026-11-18T00:00:00Z', state, segments: [], toolCalls: 0, toolErrors: 0,
  taskState: { objective: '测试目标', targets: Array.from({ length: 3 }, (_, index) => ({ key: `k${index}`, label: `任务${index + 1}`, status: 'pending' })) },
});

let roCallback: ResizeObserverCallback | undefined;
class RecordingRO {
  constructor(callback: ResizeObserverCallback) { roCallback = callback; }
  observe() {} unobserve() {} disconnect() {}
}

/** 打桩布局指标：视口高度、视口滚动高度（溢出）、内容自然高度、清单展开所需高度。 */
const setMetrics = (viewportClient: number, viewportScroll: number, contentNatural: number, bodyH = 160) => {
  const viewport = document.querySelector('.conversation')!;
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: viewportClient });
  Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: viewportScroll });
  const content = document.querySelector('.conversation-content')!;
  Object.defineProperty(content, 'scrollHeight', { configurable: true, value: contentNatural });
  const body = document.querySelector('.task-dock-body-wrap')!;
  Object.defineProperty(body, 'scrollHeight', { configurable: true, value: bodyH });
};

const fireResize = () => act(() => { roCallback?.([], {} as unknown as ResizeObserver); });
const dockState = () => document.querySelector('.task-dock')?.getAttribute('data-open');
const bar = () => screen.getByRole('button', { name: /任务1/ });

function Host({ reply }: { reply: TaskReply }) {
  return <div className="chat-panel">
    <div className="conversation"><div className="conversation-content"></div></div>
    <div className="composer-dock"><TaskDock reply={reply} /></div>
  </div>;
}

describe('任务坞自动展开/折叠', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'ResizeObserver', { value: RecordingRO, configurable: true });
    roCallback = undefined;
  });

  it('运行中空间充足：自动展开', () => {
    render(<Host reply={reply('running')} />);
    setMetrics(800, 800, 300);
    fireResize();
    expect(dockState()).toBe('true');
    expect(bar()).toHaveAttribute('aria-expanded', 'true');
  });

  it('运行中空间不足：保持折叠', () => {
    render(<Host reply={reply('running')} />);
    setMetrics(800, 1200, 1200);
    fireResize();
    expect(dockState()).toBe('false');
    expect(bar()).toHaveAttribute('aria-expanded', 'false');
  });

  it('运行中内容增长挤出视口：自动折叠', () => {
    render(<Host reply={reply('running')} />);
    setMetrics(800, 800, 300);
    fireResize();
    expect(dockState()).toBe('true');
    setMetrics(800, 1200, 1200);
    fireResize();
    expect(dockState()).toBe('false');
  });

  it('任务结束：无论展开与否都折叠', () => {
    const { rerender } = render(<Host reply={reply('running')} />);
    setMetrics(800, 800, 300);
    fireResize();
    expect(dockState()).toBe('true');
    rerender(<Host reply={reply('completed')} />);
    expect(dockState()).toBe('false');
  });

  it('手动切换后自动行为让位，任务结束仍折叠', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Host reply={reply('running')} />);
    setMetrics(800, 800, 300);
    fireResize();
    expect(dockState()).toBe('true');
    await user.click(bar());
    expect(dockState()).toBe('false');
    fireResize();
    expect(dockState()).toBe('false');
    await user.click(bar());
    expect(dockState()).toBe('true');
    rerender(<Host reply={reply('completed')} />);
    expect(dockState()).toBe('false');
  });

  it('优先显示正在执行的步骤，而不是第一个待处理步骤', () => {
    const running = reply('running');
    running.taskState!.targets![0].status = 'pending';
    running.taskState!.targets![1].status = 'in_progress';
    render(<Host reply={running} />);
    expect(screen.getByRole('button', { name: /任务2/ })).toBeInTheDocument();
  });
});
