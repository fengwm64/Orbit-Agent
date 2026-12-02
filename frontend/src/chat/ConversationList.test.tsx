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
});

it('cycles the sidebar theme button through system, light and dark', async () => {
  const user = userEvent.setup();
  render(<ConversationList {...props()} />);
  for (const [label, preference] of [['跟随系统', 'light'], ['浅色', 'dark'], ['深色', 'system']]) {
    await user.click(screen.getByRole('button', { name: new RegExp('主题：' + label) }));
    expect(localStorage.getItem('orbit.theme-v1')).toBe(preference);
  }
});
