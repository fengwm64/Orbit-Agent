import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import App from './App';
import { initialData, useWorkspace, workspaceStore } from './store';
import type { ConversationSnapshot } from './types';

vi.mock('./store', { spy: true });

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('引用资料后恢复原输入框，首条消息抵达时保留焦点和待发附件', async () => {
  const conversation = { id: 'session', title: '当前会话', createdAt: '', updatedAt: '', model: 'test', status: 'idle', busy: false };
  const snapshot: ConversationSnapshot = {
    workspaceId: 'workspace', conversationId: conversation.id, serverId: 'server', model: 'test', models: [],
    status: 'idle', busy: false, thinkingLevel: 'medium', sequence: 0, conversation, events: [],
    capabilities: { observations: true, modelSelection: false, messageEditing: true },
  };
  const workspace: ReturnType<typeof useWorkspace> = {
    ready: true, connection: 'online', selectedId: conversation.id, conversations: { session: conversation },
    data: { session: initialData(snapshot) }, taskDetails: {}, titleMaxLength: 80, tools: [],
  };
  vi.mocked(useWorkspace).mockReturnValue(workspace);
  vi.spyOn(workspaceStore, 'start').mockResolvedValue();
  const file = { fileId: 'report', safeName: 'report.csv', name: 'report.csv', mimeType: 'text/csv',
    isImage: false, bytes: 8, previewable: true, createdAt: '2026-12-01', contentUrl: '/files/report' };
  const fetcher = vi.fn(async (url: string) => url === '/api/library/files'
    ? Response.json({ files: [file] }) : Response.json({ ...file, artifactId: 'copy' }));
  vi.stubGlobal('fetch', fetcher);
  const { rerender } = render(<App />);
  const prompt = screen.getByRole('textbox');
  expect(prompt.closest('.conversation-stage')).toHaveClass('is-empty');
  fireEvent.change(prompt, { target: { value: '分析趋势' } });
  const nav = within(screen.getByRole('navigation', { name: '应用导航' }));
  fireEvent.click(nav.getByRole('button', { name: '资料空间' }));
  expect(nav.getByRole('button', { name: '资料空间' })).toHaveAttribute('aria-current', 'page');
  fireEvent.click(await screen.findByRole('button', { name: '引用到当前会话' }));
  expect(nav.getByRole('button', { name: '对话' })).toHaveAttribute('aria-current', 'page');
  expect(screen.queryByRole('region', { name: '资料空间' })).toBeNull();
  await waitFor(() => expect(prompt).toHaveFocus());
  expect(fetcher).toHaveBeenCalledWith('/api/conversations/session/attachments/from-library', expect.objectContaining({ method: 'POST' }));
  workspace.data.session = initialData({ ...snapshot, events: [{ event: 'user_message', taskId: 'task', text: '已发送', sequence: 1, timestamp: '' }] });
  rerender(<App />);
  expect(screen.getByRole('textbox')).toBe(prompt);
  expect(prompt.closest('.conversation-stage')).not.toHaveClass('is-empty');
  expect(prompt).toHaveFocus();
  expect(prompt).toHaveValue('分析趋势');
  expect(screen.getByTitle('report.csv').closest('.file-chip')?.querySelector('.badge-sheet')).toBeInTheDocument();
});

it('多主会话并发：A 会话运行中时，B 会话输入框仍可用且能正常发送消息', async () => {
  const convA = { id: 'a', title: '运行中的会话 A', createdAt: '2026-12-04T09:00:00Z', updatedAt: '2026-12-04T10:00:00Z', model: 'test', status: 'running', busy: true, taskId: 't-a', runningSubagentCount: 2 };
  const convB = { id: 'b', title: '空闲会话 B', createdAt: '2026-12-04T09:00:00Z', updatedAt: '2026-12-04T09:30:00Z', model: 'test', status: 'idle', busy: false };
  const snapA: ConversationSnapshot = {
    workspaceId: 'w', conversationId: 'a', serverId: 's', model: 'test', models: [],
    status: 'running', busy: true, taskId: 't-a', thinkingLevel: 'medium', sequence: 1, conversation: convA, events: [],
    asyncTasks: [], capabilities: { observations: true, modelSelection: false, messageEditing: true },
  };
  const snapB: ConversationSnapshot = {
    workspaceId: 'w', conversationId: 'b', serverId: 's', model: 'test', models: [],
    status: 'idle', busy: false, thinkingLevel: 'medium', sequence: 0, conversation: convB, events: [],
    asyncTasks: [], capabilities: { observations: true, modelSelection: false, messageEditing: true },
  };
  vi.mocked(useWorkspace).mockReturnValue({
    ready: true, connection: 'online', selectedId: 'b',
    conversations: { a: convA, b: convB },
    data: { a: initialData(snapA), b: initialData(snapB) },
    taskDetails: {},
    titleMaxLength: 80, tools: [],
  });
  vi.spyOn(workspaceStore, 'start').mockResolvedValue();
  const send = vi.spyOn(workspaceStore, 'send').mockResolvedValue();

  render(<App />);
  expect(document.querySelector('.global-busy-note')).toBeNull();
  expect(screen.getByLabelText('2 个后台任务运行中')).toBeInTheDocument();

  const prompt = screen.getByRole('textbox');
  fireEvent.change(prompt, { target: { value: '在 B 会话并发发送' } });
  const sendButton = screen.getByRole('button', { name: '发送' });
  expect(sendButton).toBeEnabled();
  fireEvent.click(sendButton);

  await waitFor(() => expect(send).toHaveBeenCalledWith('在 B 会话并发发送', 'test', 'medium', false, undefined, undefined));
});
