import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskDock } from './TaskDock';
import type { TaskReply } from './projection';

const reply = (state: TaskReply['state']): TaskReply => ({
  taskId: 't1', timestamp: '2026-11-18T00:00:00Z', state, segments: [], toolCalls: 0, toolErrors: 0,
  taskState: { objective: '测试目标', steps: Array.from({ length: 3 }, (_, index) => ({ id: `k${index}`, title: `任务${index + 1}`, status: 'pending' })) },
});

const dockState = () => document.querySelector('.task-dock')?.getAttribute('data-open');
const bar = () => screen.getByRole('button', { name: /任务1/ });

describe('任务坞展开与折叠', () => {
  it('运行中默认折叠以节省纵向空间，手动展开后任务结束自动收起', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<TaskDock reply={reply('running')} />);
    expect(dockState()).toBe('false');
    expect(bar()).toHaveAttribute('aria-expanded', 'false');
    await user.click(bar());
    expect(dockState()).toBe('true');
    expect(bar()).toHaveAttribute('aria-expanded', 'true');
    rerender(<TaskDock reply={reply('completed')} />);
    expect(dockState()).toBe('false');
    expect(bar()).toHaveAttribute('aria-expanded', 'false');
  });

  it('已完成任务初始折叠，且支持手动展开与收起', async () => {
    const user = userEvent.setup();
    render(<TaskDock reply={reply('completed')} />);
    expect(dockState()).toBe('false');
    await user.click(bar());
    expect(dockState()).toBe('true');
    await user.click(bar());
    expect(dockState()).toBe('false');
  });

  it('受阻步骤渲染红色感叹号标记与受阻前缀', () => {
    const blocked = reply('running');
    blocked.taskState!.steps[0].status = 'blocked';
    render(<TaskDock reply={blocked} />);
    expect(screen.getByText('!')).toBeInTheDocument();
    expect(document.querySelector('li.blocked .task-mark')?.textContent).toBe('!');
    expect(document.querySelector('.task-blocked-tag')?.textContent).toContain('受阻');
  });

  it('优先显示正在执行的步骤，而不是第一个待处理步骤', () => {
    const running = reply('running');
    running.taskState!.steps[0].status = 'pending';
    running.taskState!.steps[1].status = 'in_progress';
    render(<TaskDock reply={running} />);
    expect(screen.getByRole('button', { name: /任务2/ })).toBeInTheDocument();
  });
});
