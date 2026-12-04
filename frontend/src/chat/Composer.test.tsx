import { StrictMode, useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FileLibrary } from './FileLibrary';
import type { LibraryFile } from '../app/types';
import { Composer, resetComposerDrafts, type ComposerRequest } from './Composer';
import { workspaceStore } from '../app/store';
import type { WorkspaceState } from '../app/types';

const state: WorkspaceState = {
  workspaceId: 'w', conversationId: 'a', serverId: 's', status: 'idle', busy: false,
  model: 'test', models: [], thinkingLevel: 'medium', sequence: 0,
  capabilities: { observations: true, modelSelection: false, messageEditing: true },
};

const originalFile = { libraryFileId: 'lib-0', artifactId: 'original-file', name: '原始.txt', bytes: 4, mimeType: 'text/plain', isImage: false };
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function Host({ conversationId, mount }: { conversationId: string; mount: number }) {
  const [select, setSelect] = useState<(file: LibraryFile) => void>();
  const [edit, setEdit] = useState<ComposerRequest>();
  return <>
    <button onClick={() => setEdit({ conversationId, id: 1, taskId: 't', text: 'original', attachments: [originalFile] })}>Edit</button>
    <Composer onOpenLibrary={callback => setSelect(() => callback)} key={mount} conversationId={conversationId} state={{ ...state, conversationId }}
      editRequest={edit} onEditRequestConsumed={() => setEdit(undefined)} onPromptRequestConsumed={() => {}} />
    {select && <FileLibrary onAttach={file => { select(file); setSelect(undefined); }} />}
  </>;
}

beforeEach(() => resetComposerDrafts());

it.each(['', 'unsent draft'])('restores draft %j after edit submission and preserves it across switch or remount', async previous => {
  const send = vi.spyOn(workspaceStore, 'send').mockResolvedValue(undefined);
  const view = (conversationId: string, mount = 0) => <StrictMode><Host conversationId={conversationId} mount={mount} /></StrictMode>;
  const { rerender } = render(view('a'));
  const input = () => screen.getByRole('textbox');
  fireEvent.change(input(), { target: { value: previous } });
  fireEvent.click(screen.getByText('Edit'));
  expect(input()).toHaveValue('original');
  fireEvent.change(input(), { target: { value: 'updated' } });
  fireEvent.click(screen.getByRole('button', { name: '保存并重新生成' }));
  await waitFor(() => expect(screen.queryByLabelText('取消修改消息')).toBeNull());
  expect(send).toHaveBeenCalledWith('updated', 'test', 'medium', false, 't', undefined);
  expect(input()).toHaveValue(previous);
  rerender(view('b'));
  expect(input()).toHaveValue('');
  rerender(view('a'));
  expect(input()).toHaveValue(previous);
  rerender(view('a', 1));
  expect(screen.queryByLabelText('取消修改消息')).toBeNull();
  expect(input()).toHaveValue(previous);
  send.mockRestore();
});

it('上传使用原始字节并串行排队，切换会话和重挂载后仍可只发送附件', async () => {
  const send = vi.spyOn(workspaceStore, 'send').mockResolvedValue(undefined);
  const pending: ((value: Response) => void)[] = [];
  const fetcher = vi.fn(() => new Promise<Response>(resolve => pending.push(resolve)));
  vi.stubGlobal('fetch', fetcher);
  const view = (id: string, mount: number) => <Host conversationId={id} mount={mount} />;
  const { container, rerender } = render(view('a', 0));
  const first = new File(['abc'], '周 报.txt', { type: 'text/plain' });
  const second = new File(['123'], '数据.bin');
  fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [first, second] } });
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  expect(fetcher).toHaveBeenCalledWith('/api/conversations/a/uploads', expect.objectContaining({
    method: 'POST', body: first, headers: { 'X-File-Name': encodeURIComponent(first.name), 'Content-Type': 'text/plain' },
  }));
  expect(screen.getByLabelText('发送')).toBeDisabled();
  rerender(view('b', 1));
  expect(screen.queryByText(first.name)).toBeNull();
  const finish = async (name: string, artifactId: string) => {
    await act(async () => pending.shift()!(Response.json({ ...originalFile, name, artifactId, sandboxSyncError: '离线' }, { status: 201 })));
  };
  await finish(first.name, 'first');
  expect(fetcher).toHaveBeenCalledTimes(2);
  await finish(second.name, 'second');
  expect(screen.getByLabelText('发送')).toBeDisabled();
  rerender(view('a', 2));
  expect(screen.getAllByLabelText('沙盒同步失败')).toHaveLength(2);
  fireEvent.click(screen.getByLabelText('移除 ' + second.name));
  fireEvent.click(screen.getByLabelText('发送'));
  await waitFor(() => expect(send).toHaveBeenCalledWith('', 'test', 'medium', false, undefined, ['first']));
  expect(screen.queryByText(first.name)).toBeNull();
});

it('编辑时移除全部附件提交空数组，粘贴新附件提交替换列表', async () => {
  const send = vi.spyOn(workspaceStore, 'send').mockResolvedValue(undefined);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...originalFile, artifactId: 'new', name: 'new.txt' })));
  const { rerender } = render(<Host conversationId="a" mount={0} />);
  fireEvent.click(screen.getByText('Edit'));
  fireEvent.click(screen.getByLabelText('移除 原始.txt'));
  fireEvent.click(screen.getByLabelText('保存并重新生成'));
  await waitFor(() => expect(send).toHaveBeenCalledWith('original', 'test', 'medium', false, 't', []));
  rerender(<Host conversationId="a" mount={1} />);
  fireEvent.click(screen.getByText('Edit'));
  fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { files: [new File(['x'], 'new.txt')] } });
  await waitFor(() => expect(screen.getByLabelText('保存并重新生成')).toBeEnabled());
  fireEvent.click(screen.getByLabelText('保存并重新生成'));
  await waitFor(() => expect(send).toHaveBeenCalledWith('original', 'test', 'medium', false, 't', ['original-file', 'new']));
});

it('拖入超限文件就地提示，失败文件可移除后继续发送', async () => {
  const fetcher = vi.fn(async () => Response.json({ message: '上传繁忙' }, { status: 429 }));
  vi.stubGlobal('fetch', fetcher);
  render(<Host conversationId="a" mount={0} />);
  const big = new File([], 'large.bin');
  Object.defineProperty(big, 'size', { value: 64 * 1024 * 1024 + 1 });
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: 'hello' } });
  fireEvent.drop(input, { dataTransfer: { files: [big] } });
  expect(screen.getByRole('alert')).toHaveTextContent('64 MiB');
  expect(fetcher).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText('移除 large.bin'));
  fireEvent.drop(input, { dataTransfer: { files: [new File(['a'], 'small.bin')] } });
  expect(await screen.findByRole('alert')).toHaveTextContent('上传繁忙');
  expect(screen.getByLabelText('发送')).toBeDisabled();
  fireEvent.click(screen.getByLabelText('移除 small.bin'));
  expect(screen.getByLabelText('发送')).toBeEnabled();
});

it('失败后从同一 chip 重试原文件，成功后可以发送', async () => {
  const send = vi.spyOn(workspaceStore, 'send').mockResolvedValue(undefined);
  const upload = vi.fn().mockResolvedValueOnce(Response.json({ message: '繁忙' }, { status: 429 }))
    .mockResolvedValueOnce(Response.json(originalFile));
  vi.stubGlobal('fetch', upload);
  render(<Host conversationId="a" mount={0} />);
  const file = new File(['retry'], originalFile.name);
  fireEvent.drop(screen.getByRole('textbox'), { dataTransfer: { files: [file] } });
  fireEvent.click(await screen.findByRole('button', { name: '重试 ' + file.name }));
  await waitFor(() => expect(screen.getByLabelText('发送')).toBeEnabled());
  expect(upload.mock.calls[1][1].body).toBe(file);
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByLabelText('发送'));
  await waitFor(() => expect(send).toHaveBeenCalledWith('', 'test', 'medium', false, undefined, [originalFile.artifactId]));
});

it('移除时中止在途重试，排队取消的文件不会上传', async () => {
  let finish!: (response: Response) => void;
  const upload = vi.fn().mockRejectedValueOnce(new Error('offline'))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  vi.stubGlobal('fetch', upload);
  render(<Host conversationId="a" mount={0} />);
  const drop = (name: string) => fireEvent.drop(screen.getByRole('textbox'),
    { dataTransfer: { files: [new File(['x'], name)] } });
  drop('first.txt');
  fireEvent.click(await screen.findByLabelText('重试 first.txt'));
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
  drop('queued.txt');
  fireEvent.click(screen.getByLabelText('移除 queued.txt'));
  fireEvent.click(screen.getByLabelText('移除 first.txt'));
  expect(upload.mock.calls[1][1].signal.aborted).toBe(true);
  await act(async () => finish(Response.json(originalFile)));
  expect(upload).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('first.txt')).toBeNull();
  expect(screen.getByLabelText('发送')).toBeDisabled();
});

const libraryRows = ['note1.txt', 'note2.txt'].map((name, i) => ({
  fileId: 'lib-' + i, name, safeName: name, bytes: 4, mimeType: 'text/plain', isImage: false,
  previewable: true, createdAt: '2026-11-15T08:00:00Z', contentUrl: '/api/library/files/lib-' + i + '/content',
}));

it('候选浮层退出时立即停止交互，快速重开保留新浮层', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ files: libraryRows })));
  render(<Host conversationId="a" mount={0} />);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '@note1' } });
  await screen.findByRole('option', { name: /note1/ });
  const panel = screen.getByRole('listbox').parentElement!;
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  Object.defineProperty(panel, 'getAnimations', { value: () => [{ finished }] });
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(panel).toHaveAttribute('inert');
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(panel).toHaveTextContent('note1.txt');
  fireEvent.change(input, { target: { value: '@note2' } });
  await act(async () => finish());
  expect(screen.getByRole('option')).toHaveTextContent('note2.txt');
  expect(panel).not.toHaveAttribute('inert');
  fireEvent.keyDown(input, { key: 'Escape' });
  await waitFor(() => expect(panel).not.toBeInTheDocument());
});

it('邮箱不触发，光标前的 @ 支持方向键与 Tab 选择，IME 回车保留候选', async () => {
  const send = vi.spyOn(workspaceStore, 'send').mockResolvedValue(undefined);
  const fetcher = vi.fn(async (url: string) => url === '/api/library/files'
    ? Response.json({ files: libraryRows }) : Response.json({ ...originalFile, name: libraryRows[1].name }));
  vi.stubGlobal('fetch', fetcher);
  render(<Host conversationId="a" mount={0} />);
  const input = screen.getByRole<HTMLTextAreaElement>('textbox');
  fireEvent.change(input, { target: { value: 'name@example.com' } });
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '读 @note1.txt 后续', selectionStart: 5, selectionEnd: 5 } });
  const options = await screen.findAllByRole('option');
  expect(options[0]).toHaveAttribute('aria-selected', 'true');
  fireEvent.keyDown(input, { key: 'ArrowUp' });
  expect(options[1]).toHaveAttribute('aria-selected', 'true');
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(options[0]).toHaveAttribute('aria-selected', 'true');
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  expect(input).toHaveValue('读 @note1.txt 后续');
  expect(send).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Tab' });
  expect(input).toHaveValue('读  后续');
  expect(input.selectionStart).toBe(2);
  await waitFor(() => expect(screen.getByLabelText('发送')).toBeEnabled());
  expect(fetcher).toHaveBeenCalledWith('/api/conversations/a/attachments/from-library',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ fileId: 'lib-1' }) }));
  fireEvent.click(screen.getByLabelText('发送'));
  await waitFor(() => expect(send).toHaveBeenCalledWith('读  后续', 'test', 'medium', false, undefined, ['original-file']));
});

it('Escape 保留文字，重新引用失败文件不重复，重试使用原 fileId 发送附件', async () => {
  const send = vi.spyOn(workspaceStore, 'send').mockResolvedValue(undefined);
  const attach = vi.fn().mockResolvedValueOnce(Response.json({ message: '稍后重试' }, { status: 429 }))
    .mockResolvedValueOnce(Response.json(originalFile));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => url === '/api/library/files'
    ? Response.json({ files: libraryRows }) : attach(init)));
  render(<Host conversationId="a" mount={0} />);
  const input = screen.getByRole('textbox');
  const type = (value: string) => fireEvent.change(input, { target: { value } });
  type('@');
  await screen.findAllByRole('option');
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(input).toHaveValue('@');
  type('@note1');
  await screen.findByRole('option');
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(await screen.findByText('稍后重试')).toBeVisible();
  expect(screen.getByLabelText('发送')).toBeDisabled();
  type('@note1');
  fireEvent.click(await screen.findByRole('option'));
  expect(attach).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByLabelText('重试 note1.txt'));
  await waitFor(() => expect(screen.getByLabelText('发送')).toBeEnabled());
  expect(attach.mock.calls.map(([init]) => JSON.parse(init.body))).toEqual([{ fileId: 'lib-0' }, { fileId: 'lib-0' }]);
  fireEvent.click(screen.getByLabelText('发送'));
  await waitFor(() => expect(send).toHaveBeenCalledWith('', 'test', 'medium', false, undefined, ['original-file']));
});

it('编辑历史消息时重复选择同一资料库文件保留原会话工件', async () => {
  const send = vi.spyOn(workspaceStore, 'send').mockResolvedValue(undefined);
  const fetcher = vi.fn(async () => Response.json({ files: libraryRows }));
  vi.stubGlobal('fetch', fetcher);
  render(<Host conversationId="a" mount={0} />);
  fireEvent.click(screen.getByText('Edit'));
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '更新 @note1' } });
  fireEvent.click(await screen.findByRole('option'));
  expect(fetcher.mock.calls).toHaveLength(1);
  fireEvent.click(screen.getByLabelText('保存并重新生成'));
  await waitFor(() => expect(send).toHaveBeenCalledWith('更新', 'test', 'medium', false, 't', undefined));
});

it('无匹配时可从输入框打开资料库，选择后加入当前编辑草稿', async () => {
  const send = vi.spyOn(workspaceStore, 'send').mockResolvedValue(undefined);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/library/files'
    ? Response.json({ files: libraryRows }) : Response.json({ ...originalFile, artifactId: 'copied' })));
  render(<Host conversationId="a" mount={0} />);
  fireEvent.click(screen.getByText('Edit'));
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '看看 @其他' } });
  await screen.findByText('没有匹配的文件');
  fireEvent.click(screen.getByRole('button', { name: '打开资料库' }));
  fireEvent.click((await screen.findAllByRole('button', { name: '引用到当前会话' }))[1]);
  expect(input).toHaveValue('看看 ');
  await waitFor(() => expect(screen.getByLabelText('保存并重新生成')).toBeEnabled());
  fireEvent.click(screen.getByLabelText('保存并重新生成'));
  await waitFor(() => expect(send).toHaveBeenCalledWith('看看', 'test', 'medium', false, 't', ['original-file', 'copied']));
});

it('在 @ 入口拖入资料库的文件只上传一次，取消引用后忽略迟到的响应', async () => {
  const added = libraryRows[0];
  let finish!: (response: Response) => void;
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    if (url === '/api/library/files') return init.method === 'POST' ? Response.json(added) : Response.json({ files: [] });
    if (url.endsWith('/attachments/from-library')) return new Promise<Response>(resolve => { finish = resolve; });
    throw new Error('意外请求 ' + url);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<Host conversationId="a" mount={0} />);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '@' } });
  await screen.findByText('资料库为空');
  fireEvent.click(screen.getByRole('button', { name: '打开资料库' }));
  await screen.findByText('资料库为空，可上传或拖入文件。');
  fireEvent.drop(screen.getByRole('region', { name: '资料空间' }), { dataTransfer: { files: [new File(['a'], added.name)] } });
  fireEvent.click(await screen.findByRole('button', { name: '引用到当前会话' }));
  await waitFor(() => expect(finish).toBeDefined());
  const writes = fetcher.mock.calls.filter(([, init]) => init.method === 'POST');
  expect(writes.map(([url]) => url)).toEqual(['/api/library/files', '/api/conversations/a/attachments/from-library']);
  fireEvent.click(screen.getByLabelText('移除 ' + added.name));
  expect(writes[1][1].signal?.aborted).toBe(true);
  await act(async () => finish(Response.json(originalFile)));
  expect(screen.queryByLabelText('待发送附件')).toBeNull();
  expect(screen.getByLabelText('发送')).toBeDisabled();
});

it('deepseek-flash 支持 max 档并重置到 high；xhigh 与 max 文案区分清晰', async () => {
  const send = vi.spyOn(workspaceStore, 'send').mockResolvedValue(undefined);
  const modelState: WorkspaceState = {
    ...state,
    model: 'deepseek-flash',
    thinkingLevel: 'high',
    capabilities: { ...state.capabilities, modelSelection: true },
    models: [
      { id: 'deepseek-flash', name: 'DeepSeek-Flash', thinkingLevels: ['off', 'low', 'high', 'max'], defaultThinkingLevel: 'high', supportsFast: false },
      { id: 'gpt-6-luna', name: 'GPT-6-Luna', thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], supportsFast: true },
    ],
  };
  render(<Composer onOpenLibrary={() => {}} conversationId="a" state={modelState}
    onEditRequestConsumed={() => {}} onPromptRequestConsumed={() => {}} />);

  const pill = screen.getByRole('button', { name: '选择模型与推理强度' });
  expect(pill.querySelector('.pill-thinking')).toHaveTextContent('High');
  fireEvent.click(pill);

  const slider = screen.getByRole('slider', { name: '思考强度' });
  fireEvent.keyDown(slider, { key: 'Home' });
  expect(pill.querySelector('.pill-thinking')).toHaveTextContent('Off');

  fireEvent.click(screen.getByRole('button', { name: '重置为默认思考强度' }));
  expect(pill.querySelector('.pill-thinking')).toHaveTextContent('High');

  fireEvent.keyDown(slider, { key: 'End' });
  expect(screen.getByText('Max', { selector: '.picker-model b' })).toBeInTheDocument();
  expect(pill.querySelector('.pill-thinking')).toHaveTextContent('Max');

  fireEvent.change(screen.getByRole('textbox'), { target: { value: '用 max 档执行' } });
  fireEvent.click(screen.getByLabelText('发送'));
  await waitFor(() => expect(send).toHaveBeenCalledWith('用 max 档执行', 'deepseek-flash', 'max', false, undefined, undefined));

  fireEvent.click(screen.getByRole('button', { name: 'DeepSeek-Flash' }));
  fireEvent.click(screen.getByRole('button', { name: 'GPT-6-Luna' }));
  fireEvent.click(pill);
  const lunaSlider = screen.getByRole('slider', { name: '思考强度' });
  fireEvent.keyDown(lunaSlider, { key: 'End' });
  expect(pill.querySelector('.pill-thinking')).toHaveTextContent('Max');
  fireEvent.keyDown(lunaSlider, { key: 'ArrowLeft' });
  expect(pill.querySelector('.pill-thinking')).toHaveTextContent('XHigh');
  expect(screen.getByText('XHigh', { selector: '.picker-model b' })).toBeInTheDocument();
});
