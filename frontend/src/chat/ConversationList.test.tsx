import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConversationList } from './ConversationList';
import type { ConversationSummary } from '../app/types';

const conversations: ConversationSummary[] = [
  { id: 'a', title: '运行中的会话', createdAt: '2026-11-15T08:00:00Z', updatedAt: '2026-11-15T09:00:00Z', model: 'model', status: 'running', busy: true },
  { id: 'b', title: '普通会话', createdAt: '2026-11-15T08:00:00Z', updatedAt: '2026-11-15T09:00:00Z', model: 'model', status: 'completed', busy: false },
];
function props() {
  return { conversations, selectedId: 'b', maxTitleLength: 40,
    onSelect: vi.fn(), onCreate: vi.fn(), onCollapse: vi.fn(),
    onRename: vi.fn().mockResolvedValue(undefined), onDelete: vi.fn().mockResolvedValue(undefined) };
}

describe('会话操作', () => {
  it('重命名校验并保存，运行中禁止删除', async () => {
    const user = userEvent.setup(), callbacks = props();
    render(<ConversationList {...callbacks} />);
    expect(screen.queryByText('手机自动化会话')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '打开「运行中的会话」操作菜单' }));
    expect(screen.getByRole('menuitem', { name: '删除' })).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: '打开「普通会话」操作菜单' }));
    await user.click(screen.getByRole('menuitem', { name: '重命名' }));
    const input = screen.getByLabelText('会话标题');
    await user.clear(input); await user.type(input, '新的会话标题');
    await user.click(screen.getByRole('button', { name: '保存标题' }));
    expect(callbacks.onRename).toHaveBeenCalledWith('b', '新的会话标题');
  });
  it('删除需要确认，取消不请求，确认只调用一次', async () => {
    const user = userEvent.setup(), callbacks = props();
    render(<ConversationList {...callbacks} />);
    await user.click(screen.getByRole('button', { name: '打开「普通会话」操作菜单' }));
    await user.click(screen.getByRole('menuitem', { name: '删除' }));
    expect(screen.getByText('消息、Pi 上下文、观察和请求记录将永久删除，无法恢复。已经执行的手机动作不会撤销。')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(callbacks.onDelete).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '打开「普通会话」操作菜单' }));
    await user.click(screen.getByRole('menuitem', { name: '删除' }));
    await user.click(screen.getByRole('button', { name: '永久删除' }));
    expect(callbacks.onDelete).toHaveBeenCalledTimes(1);
    expect(callbacks.onDelete).toHaveBeenCalledWith('b');
  });

  it('同时展示多个运行中会话的状态指示及 runningSubagentCount 徽标', () => {
    const concurrent: ConversationSummary[] = [
      { id: 'a', title: '并发会话 A', createdAt: '2026-12-04T08:00:00Z', updatedAt: '2026-12-04T10:00:00Z', model: 'model', status: 'running', busy: true, runningSubagentCount: 2 },
      { id: 'b', title: '并发会话 B', createdAt: '2026-12-04T08:00:00Z', updatedAt: '2026-12-04T09:50:00Z', model: 'model', status: 'running', busy: true, runningSubagentCount: 0 },
      { id: 'c', title: '仅后台运行 C', createdAt: '2026-12-04T08:00:00Z', updatedAt: '2026-12-04T09:40:00Z', model: 'model', status: 'idle', busy: false, runningSubagentCount: 1 },
    ];
    render(<ConversationList {...props()} conversations={concurrent} selectedId="a" />);
    expect(screen.getAllByLabelText('运行中')).toHaveLength(2);
    expect(screen.getByLabelText('2 个后台任务运行中')).toHaveTextContent('2');
    expect(screen.getByLabelText('1 个后台任务运行中')).toHaveTextContent('1');
    expect(screen.queryByLabelText('0 个后台任务运行中')).not.toBeInTheDocument();
  });

  it('[P2-1] 存在后台子任务时禁用删除并展示提示', async () => {
    const user = userEvent.setup();
    const callbacks = props();
    const list: ConversationSummary[] = [
      { id: 'c', title: '后台运行会话', createdAt: '2026-12-04T08:00:00Z', updatedAt: '2026-12-04T09:40:00Z', model: 'model', status: 'idle', busy: false, runningSubagentCount: 2 },
    ];
    render(<ConversationList {...callbacks} conversations={list} selectedId="c" />);
    await user.click(screen.getByRole('button', { name: '打开「后台运行会话」操作菜单' }));
    const deleteItem = screen.getByRole('menuitem', { name: '删除' });
    expect(deleteItem).toHaveAttribute('aria-disabled', 'true');
    expect(deleteItem).toHaveAttribute('title', '有 2 个后台任务运行中，请先停止后再删除。');
    expect(screen.getByText('有 2 个后台任务运行中，请先停止后再删除。')).toBeInTheDocument();
  });

  it('[P2-1] 确认删除前会话变为忙碌或启动后台任务时中止删除请求', async () => {
    const user = userEvent.setup();
    const callbacks = props();
    const { rerender } = render(<ConversationList {...callbacks} />);

    await user.click(screen.getByRole('button', { name: '打开「普通会话」操作菜单' }));
    await user.click(screen.getByRole('menuitem', { name: '删除' }));
    const confirmBtn = screen.getByRole('button', { name: '永久删除' });
    expect(confirmBtn).toBeEnabled();

    // 确认前会话刚启动了后台任务
    const updated: ConversationSummary[] = conversations.map(item => (
      item.id === 'b' ? { ...item, runningSubagentCount: 1 } : item
    ));
    rerender(<ConversationList {...callbacks} conversations={updated} />);

    expect(screen.getByRole('alert')).toHaveTextContent('有 1 个后台任务运行中，请先停止后再删除。');
    expect(screen.getByRole('button', { name: '永久删除' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '永久删除' }));
    expect(callbacks.onDelete).not.toHaveBeenCalled();
  });

  it('[M2] 展示 unreadSubagentCount 红点徽标并与 runningSubagentCount 协调排布', () => {
    const list: ConversationSummary[] = [
      {
        id: 'u1', title: '有未读且运行中', createdAt: '2026-12-04T08:00:00Z', updatedAt: '2026-12-04T10:00:00Z',
        model: 'model', status: 'idle', busy: false, runningSubagentCount: 1, unreadSubagentCount: 2,
      },
      {
        id: 'u2', title: '仅未读', createdAt: '2026-12-04T08:00:00Z', updatedAt: '2026-12-04T09:50:00Z',
        model: 'model', status: 'completed', busy: false, runningSubagentCount: 0, unreadSubagentCount: 1,
      },
      {
        id: 'u3', title: '全部已读', createdAt: '2026-12-04T08:00:00Z', updatedAt: '2026-12-04T09:40:00Z',
        model: 'model', status: 'completed', busy: false, runningSubagentCount: 0, unreadSubagentCount: 0,
      },
    ];
    render(<ConversationList {...props()} conversations={list} selectedId="u1" />);
    expect(screen.getByLabelText('2 个后台任务未读')).toHaveTextContent('2');
    expect(screen.getByLabelText('1 个后台任务运行中')).toHaveTextContent('1');
    expect(screen.getByLabelText('1 个后台任务未读')).toHaveTextContent('1');
    expect(screen.queryByLabelText('0 个后台任务未读')).not.toBeInTheDocument();
  });
});
