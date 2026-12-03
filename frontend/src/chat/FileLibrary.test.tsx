import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FileLibrary } from './FileLibrary';
import { ConversationFiles } from './ConversationFiles';
import { useLibraryFiles } from '../app/library';
import type { LibraryFile } from '../app/types';

afterEach(() => vi.unstubAllGlobals());
function metadata(name: string, mimeType = 'text/plain'): LibraryFile {
  return { fileId: name, safeName: name, name, mimeType, previewable: true, isImage: mimeType.startsWith('image/'),
    bytes: 5, createdAt: '2026-12-01T08:00:00Z', contentUrl: '/api/library/files/' + encodeURIComponent(name) + '/content' };
}
function row(name: string) { return within(screen.getByText(name).closest('li')!); }

it('搜索、串行上传、超限提示和确认删除更新打开的资料库', async () => {
  const initial = metadata('memo.txt');
  const pending: ((res: Response) => void)[] = [];
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    if (init?.method === 'POST') return new Promise<Response>(resolve => pending.push(resolve));
    return Response.json({ files: [initial] });
  });
  vi.stubGlobal('fetch', fetcher);
  const attach = vi.fn();
  render(<FileLibrary onAttach={attach} />);
  await screen.findByText('memo.txt');
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: 'unknown' } });
  expect(screen.getByText('没有匹配的文件')).toBeVisible();
  fireEvent.change(search, { target: { value: 'MEMO' } });
  fireEvent.click(row('memo.txt').getByRole('button', { name: '引用到当前会话' }));
  expect(attach).toHaveBeenCalledWith(initial);
  fireEvent.change(search, { target: { value: '' } });
  const first = new File(['a'], '周 报.txt', { type: 'text/plain' });
  const second = new File(['b'], 'data.bin');
  const big = new File([], 'big.bin');
  Object.defineProperty(big, 'size', { value: 64 * 1024 * 1024 + 1 });
  fireEvent.drop(screen.getByRole('region', { name: '资料空间' }), { dataTransfer: { files: [big] } });
  expect(screen.getByRole('alert')).toHaveTextContent('64 MiB');
  fireEvent.change(screen.getByLabelText('选择资料库文件'), { target: { files: [first, second] } });
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  expect(fetcher).toHaveBeenLastCalledWith('/api/library/files', expect.objectContaining({ body: first,
    headers: { 'Content-Type': 'text/plain', 'X-File-Name': encodeURIComponent(first.name) } }));
  await act(async () => pending.shift()!(Response.json(metadata(first.name))));
  expect(row(first.name).getByRole('link', { name: '下载' })).toHaveAttribute('download', first.name);
  expect(fetcher).toHaveBeenLastCalledWith('/api/library/files', expect.objectContaining({ body: second }));
  await act(async () => pending.shift()!(Response.json(metadata(second.name))));
  fireEvent.click(row(first.name).getByText('删除'));
  fireEvent.click(row(first.name).getByText('确认删除'));
  await waitFor(() => expect(screen.queryByText(first.name)).toBeNull());
  expect(fetcher).toHaveBeenLastCalledWith('/api/library/files/' + encodeURIComponent(first.name), { method: 'DELETE' });
  expect(screen.getByText(second.name)).toBeVisible();
});

it('复用安全预览，文本按字节截断，图片和 PDF 可预览，HTML/SVG 仅下载', async () => {
  const items = [metadata('a.svg', 'image/svg+xml'), metadata('b.html', 'text/html'), metadata('c.pdf', 'application/pdf'),
    metadata('d.png', 'image/png'), metadata('e.txt')];
  const fetcher = vi.fn(async (url: string) => url === '/api/library/files'
    ? Response.json({ files: items }) : new Response('<b>test</b>' + 'a'.repeat(131073)));
  vi.stubGlobal('fetch', fetcher);
  render(<FileLibrary />);
  await screen.findByText('a.svg');
  for (const file of items.slice(0, 2)) {
    expect(row(file.name).queryByText('预览')).toBeNull();
    expect(row(file.name).getByRole('link', { name: '下载' })).toHaveAttribute('href', file.contentUrl);
    expect(row(file.name).getByRole('button', { name: '引用到当前会话' })).toBeDisabled();
  }
  expect(row('c.pdf').getByRole('link', { name: '预览' })).toHaveAttribute('target', '_blank');
  fireEvent.click(screen.getByRole('button', { name: '列表视图' }));
  expect(screen.getByRole('list')).toHaveClass('view-list');
  fireEvent.click(within(screen.getByRole('group', { name: '文件类型' })).getByText('图像'));
  expect(screen.queryByText('c.pdf')).toBeNull();
  fireEvent.click(within(screen.getByRole('complementary')).getByText('全部'));
  expect(row('c.pdf').getByTitle('c.pdf').closest('li')?.querySelector('.badge-pdf')).toBeInTheDocument();
  fireEvent.click(row('d.png').getByText('预览'));
  expect(screen.getByRole('img', { name: 'd.png' })).toHaveAttribute('src', items[3].contentUrl + '?inline=1');
  fireEvent.click(screen.getByLabelText('关闭预览'));
  fireEvent.click(row('e.txt').getByText('预览'));
  await screen.findByText('仅显示前 128 KiB，下载可查看全文。');
  expect(fetcher).toHaveBeenLastCalledWith(items[4].contentUrl + '?inline=1&maxBytes=131073', expect.anything());
  const pre = screen.getByRole('dialog', { name: 'e.txt' }).querySelector('pre')!;
  expect(pre.textContent).toHaveLength(131072);
  expect(pre.querySelector('b')).toBeNull();
});

function LibraryNames() {
  const { files } = useLibraryFiles('');
  return <output>{files.map(file => file.name).join(',')}</output>;
}

it.each([false, true])('会话文件收藏支持错误重试、进行中反馈与资料库同步 (交付 %s)', async delivered => {
  const file = metadata('work.txt');
  const save = vi.fn().mockResolvedValueOnce(Response.json({ message: '存储繁忙' }, { status: 429 }));
  let finish!: (response: Response) => void;
  save.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  const fetcher = vi.fn(async (url: string) => url === '/api/library/files' ? Response.json({ files: [] }) : save());
  vi.stubGlobal('fetch', fetcher);
  render(<><ConversationFiles id="conv" files={[{ ...file, artifactId: 'artifact' }]} delivered={delivered} /><LibraryNames /></>);
  fireEvent.click(screen.getByRole('button', { name: '存入资料库：work.txt' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('存储繁忙');
  fireEvent.click(screen.getByRole('button', { name: '存入资料库：work.txt' }));
  expect(screen.getByRole('button', { name: '收藏中…：work.txt' })).toBeDisabled();
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  await act(async () => finish(Response.json(file, { status: 201 })));
  expect(screen.getByRole('button', { name: '已存入资料库：work.txt' })).toBeVisible();
  expect(screen.getByRole('status')).toHaveTextContent('work.txt');
  expect(fetcher).toHaveBeenLastCalledWith('/api/conversations/conv/artifacts/artifact/save-to-library', { method: 'POST' });
});

it('删除失败保留文件并提示错误，可再次确认', async () => {
  const file = metadata('keep.txt');
  const remove = vi.fn().mockResolvedValueOnce(Response.json({ message: '删除失败' }, { status: 500 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => init.method === 'DELETE'
    ? remove() : Response.json({ files: [file] })));
  render(<FileLibrary />);
  await screen.findByText(file.name);
  fireEvent.click(row(file.name).getByText('删除'));
  fireEvent.click(row(file.name).getByText('确认删除'));
  expect(await screen.findByRole('alert')).toHaveTextContent('删除失败');
  fireEvent.click(row(file.name).getByText('确认删除'));
  await waitFor(() => expect(screen.queryByText(file.name)).toBeNull());
  expect(screen.queryByRole('alert')).toBeNull();
});
