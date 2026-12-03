import { useRef, useState } from 'react';
import { categories, fileType, type FileCategory } from './FileTypeBadge';
import { Search, Upload, LayoutGrid, List, Download, Eye, Trash2, CornerDownLeft, FolderOpen, Files, Image, Table2, Code2, FileText, Boxes } from 'lucide-react';
import { MAX_FILE_BYTES } from '../app/api';
import { refreshLibrary, removeLibraryFile, uploadToLibrary, useLibraryFiles } from '../app/library';
import type { LibraryFile } from '../app/types';
import { Button, IconButton } from '../components/Button';
import { FilePreview, fileSize, FileThumb, previewKind } from './ConversationFiles';

const categoryIcons = { 全部: Files, 文档: FileText, 图像: Image, 表格: Table2, 代码: Code2, 其他: Boxes };

export function FileLibrary({ onAttach }: { onAttach?: (file: LibraryFile) => void }) {
  const [query, setQuery] = useState('');
  const { files, error, loading } = useLibraryFiles(query);
  const [preview, setPreview] = useState<LibraryFile>();
  const [confirmDelete, setConfirmDelete] = useState('');
  const [deleting, setDeleting] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const [pending, setPending] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [category, setCategory] = useState<FileCategory>('全部');
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const visible = files.filter(file => category === '全部' || fileType(file.name, file.mimeType).category === category);
  const input = useRef<HTMLInputElement>(null);
  const upload = async (batch: File[]) => {
    setErrors([]); setPending(count => count + batch.length);
    for (const file of batch) {
      try {
        if (file.size > MAX_FILE_BYTES) throw new Error('单个文件不能超过 64 MiB');
        await uploadToLibrary(file);
      } catch (reason) { setErrors(current => [...current, file.name + '：' + String(reason)]); }
      finally { setPending(count => count - 1); }
    }
  };
  const remove = async (file: LibraryFile) => {
    setDeleting(file.fileId); setErrors([]);
    try { await removeLibraryFile(file.fileId); setConfirmDelete(''); }
    catch (reason) { setErrors([file.name + '：' + String(reason)]); }
    finally { setDeleting(''); }
  };

  return <section aria-label="资料空间" className={'library-workspace' + (dragging ? ' file-dragging' : '')}
        onDragOver={event => {
          event.stopPropagation();
          if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDragging(true); }
        }}
        onDragLeave={event => { if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false); }}
        onDrop={event => {
          event.preventDefault(); event.stopPropagation(); setDragging(false);
          if (event.dataTransfer.files.length) void upload(Array.from(event.dataTransfer.files));
        }}>
      <aside className="library-sidebar" aria-label="资料库分类">
        <h2><FolderOpen size={19} />个人资料库</h2>
        {categories.map(item => {
          const Icon = categoryIcons[item];
          return <button key={item} aria-pressed={item === category} onClick={() => setCategory(item)}><Icon size={16} />{item}</button>;
        })}
      </aside>
      <main className="workspace-main library-page" aria-labelledby="library-title">
        <header className="library-toolbar"><h1 id="library-title">资料空间</h1>
          <label className="library-search"><Search size={16} /><input type="search" aria-label="搜索资料库文件" placeholder="搜索文件名"
            value={query} onChange={event => setQuery(event.target.value)} /></label>
          <Button variant="primary" onClick={() => input.current?.click()}><Upload size={15} />上传文件</Button>
          <input ref={input} type="file" hidden multiple aria-label="选择资料库文件" onChange={event => {
            if (event.target.files?.length) void upload(Array.from(event.target.files));
            event.target.value = '';
          }} />
        </header>
        <div className="library-controls">
          <div className="category-pills" role="group" aria-label="文件类型">{categories.map(item =>
            <button key={item} aria-pressed={item === category} onClick={() => setCategory(item)}>{item}</button>)}</div>
          <div className="view-switch" role="group" aria-label="显示方式">
            <IconButton label="网格视图" aria-pressed={view === 'grid'} onClick={() => setView('grid')}><LayoutGrid size={16} /></IconButton>
            <IconButton label="列表视图" aria-pressed={view === 'list'} onClick={() => setView('list')}><List size={16} /></IconButton>
          </div>
        </div>
        {pending > 0 && <p role="status">正在上传，剩余 {pending} 个文件…</p>}
        {errors.length > 0 && <p className="library-error" role="alert">{errors.join('\n')}</p>}
        {error && <p className="library-error" role="alert">{error} <button onClick={refreshLibrary}>重新加载</button></p>}
        <ul className={'library-files view-' + view} aria-label="资料库文件">{visible.map(file => {
          const kind = previewKind(file);
          return <li key={file.fileId}><div className="library-cover"><FileThumb url={file.contentUrl} file={file} /></div>
            <div className="file-info"><strong title={file.name}>{file.name}</strong><small>{fileType(file.name, file.mimeType).label} · {fileSize(file.bytes)} · <time dateTime={file.createdAt}>{new Date(file.createdAt).toLocaleDateString()}</time></small></div>
            <div className="file-actions">
              <button type="button" disabled={!onAttach} onClick={() => onAttach?.(file)} title="引用到当前会话"><CornerDownLeft size={15} /><span className="sr-only">引用到当前会话</span></button>
              {kind === 'pdf' ? <a href={file.contentUrl + '?inline=1'} target="_blank" rel="noopener noreferrer" title="预览"><Eye size={15} /><span className="sr-only">预览</span></a>
                : kind && <button type="button" onClick={() => setPreview(file)} title="预览"><Eye size={15} /><span className="sr-only">预览</span></button>}
              <a href={file.contentUrl} download={file.name} title="下载"><Download size={15} /><span className="sr-only">下载</span></a>
              {confirmDelete === file.fileId ? <>
                <button type="button" disabled={!!deleting} onClick={() => void remove(file)}>{deleting ? '删除中…' : '确认删除'}</button>
                <button type="button" disabled={!!deleting} onClick={() => setConfirmDelete('')}>取消</button>
              </> : <button type="button" disabled={!!deleting} onClick={() => setConfirmDelete(file.fileId)} title="删除"><Trash2 size={15} /><span className="sr-only">删除</span></button>}
            </div>
          </li>;
        })}</ul>
        {!visible.length && !error && <p className="library-empty" role="status"><FolderOpen size={32} />{loading ? '正在读取资料库…' : query.trim() || category !== '全部' ? '没有匹配的文件' : '资料库为空，可上传或拖入文件。'}</p>}
        {preview && <FilePreview file={preview} url={preview.contentUrl} close={() => setPreview(undefined)} />}
      </main>
  </section>;
}
